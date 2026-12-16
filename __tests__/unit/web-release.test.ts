/**
 * Approving paid work on the website (#1182).
 *
 * Both web functions marked the work approved first and paid second. When the
 * payment didn't go through, the hunter had already been told "Work approved,
 * payment is on its way", the review reminders had stopped, and nothing was
 * sent. The Manage page also paid every bounty through the card endpoint, so a
 * wallet-funded one was never paid at all.
 */

import fs from 'fs';
import path from 'path';
import {
  approvalComesFirst,
  interpretPaymentsRelease,
  interpretWalletRelease,
  payThenApprove,
  recordApproval,
  recordWalletPayoutCard,
  releaseRoute,
  type ApprovalWrite,
  type ReleaseOutcome,
} from '../../supabase/functions/_shared/web-release';

const SENT: ReleaseOutcome = { ok: true, state: 'balance_credited', transferId: null, transactionId: 'tx_1' };
const REFUSED = interpretPaymentsRelease(400, { code: 'hunter_not_onboarded' });

/** Runs one approval and records what was called, in order. */
async function run(opts: {
  approvalFirst?: boolean;
  approved?: boolean;
  alreadySent?: boolean;
  release?: ReleaseOutcome;
  approve?: ApprovalWrite;
}) {
  const calls: string[] = [];
  const result = await payThenApprove<ReleaseOutcome>({
    approvalFirst: opts.approvalFirst ?? false,
    approved: opts.approved ?? false,
    wasSent: (r) => r.ok,
    approve: async () => {
      calls.push('approve');
      return opts.approve ?? 'approved';
    },
    release: opts.alreadySent
      ? null
      : async () => {
          calls.push('release');
          return opts.release ?? SENT;
        },
  });
  return { calls, result };
}

describe('payThenApprove', () => {
  it('pays first and approves second', async () => {
    const { calls, result } = await run({});
    expect(calls).toEqual(['release', 'approve']);
    expect(result).toEqual({ step: 'done', release: SENT });
  });

  it('a payment that does not go through leaves the work unapproved', async () => {
    const { calls, result } = await run({ release: REFUSED });
    expect(calls).toEqual(['release']);
    expect(result).toEqual({ step: 'not_released', release: REFUSED, approved: false });
  });

  it('paid but not recorded is its own answer, never a plain failure', async () => {
    for (const approve of ['failed', 'conflict'] as const) {
      const { calls, result } = await run({ approve });
      expect(calls).toEqual(['release', 'approve']);
      expect(result).toEqual({ step: 'not_recorded', release: SENT });
    }
  });

  it('a retry after that does not pay again', async () => {
    const { calls, result } = await run({ alreadySent: true });
    expect(calls).toEqual(['approve']);
    expect(result).toEqual({ step: 'done', release: null });
  });

  it('work the old order approved without paying can still be paid', async () => {
    const { calls, result } = await run({ approved: true });
    expect(calls).toEqual(['release']);
    expect(result).toEqual({ step: 'done', release: SENT });
  });

  it('v3 approves first, because its release endpoint refuses until it is approved', async () => {
    const paid = await run({ approvalFirst: true });
    expect(paid.calls).toEqual(['approve', 'release']);
    expect(paid.result.step).toBe('done');

    const refused = await run({ approvalFirst: true, release: REFUSED });
    expect(refused.result).toEqual({ step: 'not_released', release: REFUSED, approved: true });

    const notSaved = await run({ approvalFirst: true, approve: 'failed' });
    expect(notSaved.calls).toEqual(['approve']);
    expect(notSaved.result).toEqual({ step: 'approval_refused', why: 'failed' });
  });

  it('only v3 approves first', () => {
    expect([1, 2, 3, null, undefined].map(approvalComesFirst)).toEqual([false, false, true, false, false]);
  });

  it('and v3 release still refuses unapproved work, the reason for the exception', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../supabase/functions/bounty-payments/index.ts'), 'utf8');
    const v3 = src.slice(src.indexOf("subPath === '/release'"), src.indexOf("from('bounty_payments').select('*')"));
    expect(v3).toMatch(/\.eq\('status', 'approved'\)/);
    expect(v3).toContain("code: 'not_approved'");
  });
});

describe('recordApproval', () => {
  /** A client whose update and read answer what the test says. */
  function clients(update: { data: unknown; error: unknown }, read: { data: unknown; error: unknown } = { data: null, error: null }) {
    const seen: { update?: unknown; from?: unknown } = {};
    const asUser = {
      from: () => ({
        update: (row: unknown) => {
          seen.update = row;
          return {
            eq: () => ({
              in: (_column: string, from: unknown) => {
                seen.from = from;
                return { select: () => ({ maybeSingle: async () => update }) };
              },
            }),
          };
        },
      }),
    };
    const admin = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => read }) }) }) };
    return { asUser, admin, seen };
  }
  const quiet = () => jest.spyOn(console, 'error').mockImplementation(() => {});

  it('moves only from the statuses it was given', async () => {
    const c = clients({ data: { id: 's1' }, error: null });
    expect(await recordApproval(c, 's1', ['pending', 'revision_requested'], 'test')).toBe('approved');
    expect(c.seen.from).toEqual(['pending', 'revision_requested']);
    expect(c.seen.update).toMatchObject({ status: 'approved' });
  });

  it('someone already approved it: fine. Anything else it became: a conflict', async () => {
    expect(await recordApproval(clients({ data: null, error: null }, { data: { status: 'approved' }, error: null }), 's1', ['pending'], 'test')).toBe('approved');
    expect(await recordApproval(clients({ data: null, error: null }, { data: { status: 'rejected' }, error: null }), 's1', ['pending'], 'test')).toBe('conflict');
  });

  it('a write or read that fails is never taken for a success', async () => {
    const error = quiet();
    expect(await recordApproval(clients({ data: null, error: { message: 'no' } }), 's1', ['pending'], 'test')).toBe('failed');
    expect(await recordApproval(clients({ data: null, error: null }, { data: null, error: { message: 'no' } }), 's1', ['pending'], 'test')).toBe('failed');
    error.mockRestore();
  });
});

describe('recordWalletPayoutCard', () => {
  function admin(found: { id: string } | null) {
    const rpc = jest.fn(async () => ({ error: null }));
    const chain: Record<string, unknown> = {};
    for (const step of ['select', 'eq', 'order', 'limit']) chain[step] = () => chain;
    chain.maybeSingle = async () => ({ data: found });
    return { rpc, from: jest.fn(() => chain) };
  }
  const card = { bountyId: 'b1', hunterId: 'h1', posterId: 'p1' };

  it('points at the release the endpoint just made', async () => {
    const client = admin(null);
    await recordWalletPayoutCard(client, { ...card, transactionId: 'tx_1' }, 'test');
    expect(client.from).not.toHaveBeenCalled();
    expect(client.rpc).toHaveBeenCalledWith('fn_upsert_thread_event', expect.objectContaining({ p_ref_id: 'tx_1', p_event_type: 'payout', p_hunter_id: 'h1' }));
  });

  it('finds an earlier release, and writes nothing when there is none', async () => {
    const earlier = admin({ id: 'tx_0' });
    await recordWalletPayoutCard(earlier, { ...card, transactionId: null }, 'test');
    expect(earlier.rpc).toHaveBeenCalledWith('fn_upsert_thread_event', expect.objectContaining({ p_ref_id: 'tx_0' }));
    const none = admin(null);
    await recordWalletPayoutCard(none, { ...card, transactionId: null }, 'test');
    expect(none.rpc).not.toHaveBeenCalled();
  });
});

describe('the two web functions use it', () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../supabase/functions', p), 'utf8');
  const route = (src: string, from: string, to: string) => {
    const a = src.indexOf(from);
    const b = src.indexOf(to, a);
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    return src.slice(a, b);
  };
  const manage = route(read('poster-web/index.ts'), "seg[2] === 'confirm-completion'", '// ── GET|POST /bounties/:id/proof');
  const thread = route(read('web-account/index.ts'), "subPath === '/approve-release'", '// ── POST /finish');

  it.each([
    ['poster-web', manage],
    ['web-account', thread],
  ])('%s never approves outside payThenApprove, except for honor', (_name, src) => {
    expect(src).toContain('payThenApprove<');
    // The write itself lives in recordApproval, called through one closure.
    expect(src).not.toMatch(/from\('completion_submissions'\)\s*\.update/);
    expect(src.match(/recordApproval\(/g)).toHaveLength(1);
    const beforePaying = src.slice(0, src.indexOf('payThenApprove<'));
    const honor = beforePaying.slice(beforePaying.indexOf('if ('.concat(src === manage ? 'bounty' : 'b', '.is_for_honor)')));
    expect(beforePaying.match(/await approve\(/g)).toHaveLength(1);
    expect(honor).toMatch(/await approve\(\['pending'\]\)/);
  });

  it('the Manage page pays a wallet-funded bounty from the wallet', () => {
    expect(manage).toContain("releaseRoute(bounty.payment_architecture_version) === 'wallet'");
    expect(manage).toMatch(/functions\/v1\/\$\{viaWallet \? 'wallet' : 'bounty-payments'\}\/release/);
    const columns = route(read('poster-web/index.ts'), 'async function loadOwnedBounty', 'async function loadDecisionState');
    expect(columns).toContain('payment_architecture_version');
    expect(columns).toContain('accepted_by');
  });

  it('routing matches what each rail holds', () => {
    expect([1, 2, 3].map(releaseRoute)).toEqual(['wallet', 'bounty-payments', 'bounty-payments']);
    // The card endpoint's answer for a wallet bounty: the bug, as a fact.
    expect(interpretPaymentsRelease(404, { code: 'no_payment' }).ok).toBe(false);
    expect(interpretWalletRelease(200, { success: true, transactionId: 'tx' }).ok).toBe(true);
  });

  it('asking the hunter to set up payouts happens at most once a day per bounty', () => {
    const ask = route(read('web-account/index.ts'), 'async function askForPayoutSetup', 'async function bountyState');
    expect(ask).toMatch(/24 \* 60 \* 60 \* 1000/);
    expect(ask.indexOf('if (recent?.length) return')).toBeLessThan(ask.indexOf('await notify('));
    // Nothing was approved on v1/v2, so it must not say it was.
    expect(ask).toMatch(/approved\s*\?[\s\S]*was approved\.[\s\S]*:[\s\S]*is ready to pay you/);
  });
});
