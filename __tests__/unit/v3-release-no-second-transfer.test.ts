/**
 * v3: a bounty pays out through at most one Stripe Transfer.
 *
 * transfer.reversed set the funding row back to capture_failed, and
 * /bounty-payments/release accepted capture_failed as a retry. Stripe keeps
 * the `v3_release_<bountyId>` idempotency key for only 24 hours. After that, a
 * second release created a brand-new full transfer, which overpaid the hunter
 * or undid an admin clawback.
 *
 * The pure decision is tested directly. The endpoint and webhook take live
 * Stripe and Supabase clients, so their ordering is asserted at source level,
 * like bounty-payments-outcome-verification.test.ts.
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  isTransferReversed,
  priorV3ReleaseTransfer,
  recordV3ReleaseFinding,
  v3ReleaseAmounts,
  v3ReleaseFinding,
  V3_RELEASE_FINDING_TYPES,
} from '../../supabase/functions/_shared/v3-release-transfer';

const BOUNTY = 'b-1';
const release = (over: Record<string, unknown> = {}) => ({
  id: 'tr_1',
  amount: 9200,
  reversed: false,
  amount_reversed: 0,
  metadata: { purpose: 'bounty_release_v3', bounty_id: BOUNTY },
  ...over,
});

describe('priorV3ReleaseTransfer', () => {
  it('finds nothing in an empty or missing listing', () => {
    expect(priorV3ReleaseTransfer([], BOUNTY)).toEqual({ kind: 'none' });
    expect(priorV3ReleaseTransfer(undefined, BOUNTY)).toEqual({ kind: 'none' });
  });

  it('adopts an existing transfer that was not reversed', () => {
    const t = release();
    expect(priorV3ReleaseTransfer([t], BOUNTY)).toEqual({ kind: 'existing', transfer: t });
  });

  it('refuses after a full reversal', () => {
    const t = release({ reversed: true, amount_reversed: 9200 });
    expect(priorV3ReleaseTransfer([t], BOUNTY)).toEqual({ kind: 'reversed', transfer: t });
  });

  it('refuses after a partial reversal (a partial clawback)', () => {
    const t = release({ reversed: false, amount_reversed: 2000 });
    expect(priorV3ReleaseTransfer([t], BOUNTY).kind).toBe('reversed');
  });

  it('refuses when any of several transfers was reversed, even if another was not', () => {
    const ok = release({ id: 'tr_ok' });
    const rev = release({ id: 'tr_rev', reversed: true, amount_reversed: 9200 });
    const got = priorV3ReleaseTransfer([ok, rev], BOUNTY);
    expect(got.kind).toBe('reversed');
    expect(got.kind === 'reversed' && got.transfer.id).toBe('tr_rev');
  });

  it("ignores transfers for another bounty or purpose that share the group", () => {
    const other = release({ metadata: { purpose: 'bounty_release_v3', bounty_id: 'b-2' } });
    const notRelease = release({ metadata: { purpose: 'withdrawal', bounty_id: BOUNTY } });
    const noMeta = release({ metadata: null });
    expect(priorV3ReleaseTransfer([other, notRelease, noMeta], BOUNTY)).toEqual({ kind: 'none' });
  });

  it('isTransferReversed treats a missing amount_reversed as not reversed', () => {
    expect(isTransferReversed({ id: 'tr', reversed: null, amount_reversed: null })).toBe(false);
  });
});

// Review finding P3: an adopted transfer's split must be what Stripe sent.
describe('v3ReleaseAmounts', () => {
  const computed = { hunterCents: 9200, feeCents: 800 }; // $100 at 8%

  it('uses the computed split when nothing is adopted', () => {
    expect(v3ReleaseAmounts({ kind: 'none' }, 10000, computed)).toEqual({ ...computed, adopted: false });
  });

  it("uses an adopted transfer's own amount, even when today's rate would differ", () => {
    // First attempt ran at 5% ($95.00 sent); today's computation says 8%.
    const prior = { kind: 'existing' as const, transfer: release({ amount: 9500 }) };
    expect(v3ReleaseAmounts(prior, 10000, computed)).toEqual({ hunterCents: 9500, feeCents: 500, adopted: true });
  });

  it('never records a negative fee if Stripe sent more than the gross', () => {
    const prior = { kind: 'existing' as const, transfer: release({ amount: 10500 }) };
    expect(v3ReleaseAmounts(prior, 10000, computed)).toEqual({ hunterCents: 10500, feeCents: 0, adopted: true });
  });

  it('falls back to the computed split when the adopted transfer has no usable amount', () => {
    for (const amount of [undefined, null, 0, -5, 12.5]) {
      const prior = { kind: 'existing' as const, transfer: release({ amount }) };
      expect(v3ReleaseAmounts(prior, 10000, computed)).toEqual({ ...computed, adopted: false });
    }
  });
});

// Review findings P2: reversed and adopted releases must reach support.
describe('v3ReleaseFinding', () => {
  const base = { bountyId: BOUNTY, hunterId: 'h-1', transferId: 'tr_1', source: 'stripe_listing' as const };

  it('raises a reversed refusal as critical, keyed by bounty and transfer', () => {
    const f = v3ReleaseFinding('reversed', { ...base, amountCents: 9200, amountReversedCents: 2000 });
    expect(f.finding_type).toBe('v3_release_reversed_retry_refused');
    expect(f.severity).toBe('critical');
    expect(f.user_id).toBe('h-1');
    expect(f.details).toMatchObject({
      bounty_id: BOUNTY,
      transfer_id: 'tr_1',
      amount_cents: 9200,
      amount_reversed_cents: 2000,
      source: 'stripe_listing',
    });
    expect(String(f.details.next_step)).toContain('docs/runbooks/v3-release-reversed.md');
  });

  it('raises an adopted transfer as a warning with the resend instruction', () => {
    const f = v3ReleaseFinding('adopted', base);
    expect(f.finding_type).toBe(V3_RELEASE_FINDING_TYPES.adopted);
    expect(f.severity).toBe('warning');
    expect(String(f.details.next_step)).toContain('resend transfer.created');
  });
});

/** Minimal PostgREST-shaped fake: records the dedupe filters and the insert. */
function fakeFindingsClient(opts: { open?: unknown[]; selectError?: unknown; insertError?: unknown } = {}) {
  const calls: { filters: [string, string, unknown][]; inserted: unknown[] } = { filters: [], inserted: [] };
  const query: any = {
    select: () => query,
    eq: (col: string, val: unknown) => (calls.filters.push(['eq', col, val]), query),
    is: (col: string, val: unknown) => (calls.filters.push(['is', col, val]), query),
    limit: async () => ({ data: opts.open ?? [], error: opts.selectError ?? null }),
    insert: async (row: unknown) => (calls.inserted.push(row), { error: opts.insertError ?? null }),
  };
  return { client: { from: (table: string) => (expect(table).toBe('reconciliation_findings'), query) }, calls };
}

describe('recordV3ReleaseFinding', () => {
  const input = { bountyId: BOUNTY, hunterId: 'h-1', transferId: 'tr_1', source: 'funding_row' as const };
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errorSpy.mockRestore());

  it('inserts one finding when none is open, filtering by type, bounty and unacknowledged', async () => {
    const { client, calls } = fakeFindingsClient();
    await expect(recordV3ReleaseFinding(client, 'reversed', input)).resolves.toBe('recorded');
    expect(calls.filters).toEqual([
      ['eq', 'finding_type', 'v3_release_reversed_retry_refused'],
      ['eq', 'details->>bounty_id', BOUNTY],
      ['is', 'acknowledged_at', null],
    ]);
    expect(calls.inserted).toHaveLength(1);
  });

  it('does not insert a duplicate while a finding for this bounty is still open (poster retries)', async () => {
    const { client, calls } = fakeFindingsClient({ open: [{ id: 'f-1' }] });
    await expect(recordV3ReleaseFinding(client, 'reversed', input)).resolves.toBe('already_open');
    expect(calls.inserted).toHaveLength(0);
  });

  it('never throws: a read or write failure is logged and the refusal still goes out', async () => {
    const readFail = fakeFindingsClient({ selectError: { message: 'boom' } });
    await expect(recordV3ReleaseFinding(readFail.client, 'reversed', input)).resolves.toBe('failed');
    expect(readFail.calls.inserted).toHaveLength(0);

    const writeFail = fakeFindingsClient({ insertError: { message: 'boom' } });
    await expect(recordV3ReleaseFinding(writeFail.client, 'adopted', input)).resolves.toBe('failed');
    expect(errorSpy).toHaveBeenCalled();
  });
});

const payments = fs.readFileSync(
  path.join(__dirname, '../../supabase/functions/bounty-payments/index.ts'),
  'utf8'
);

function between(text: string, start: string, end: string): string {
  const s = text.indexOf(start);
  if (s === -1) throw new Error(`${start} not found`);
  const e = text.indexOf(end, s + start.length);
  if (e === -1) throw new Error(`${end} not found`);
  return text.slice(s, e);
}

const releaseRoute = between(
  payments,
  "if (req.method === 'POST' && subPath === '/release')",
  '// POST /bounty-payments/cancel'
);
const v3Release = releaseRoute.slice(0, releaseRoute.indexOf("from('bounty_payments').select('*')"));

describe('/bounty-payments/release (v3) never sends a second transfer', () => {
  it('refuses a row that already holds a transfer before the retryable-state check', () => {
    const guard = v3Release.indexOf('if (v3Funding.stripe_transfer_id) {');
    const stateCheck = v3Release.indexOf(
      "['authorized', 'awaiting_hunter_onboarding', 'capture_failed'].includes(v3Funding.state)"
    );
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(stateCheck);
    const branch = v3Release.slice(guard, stateCheck);
    expect(branch).toContain("code: 'transfer_reversed'");
    expect(branch).toContain('409');
    // Nothing that moves money or changes state runs before this refusal.
    for (const call of ['paymentIntents.capture(', 'transfers.create(', 'reserveAccountOperation(']) {
      expect(v3Release.indexOf(call)).toBeGreaterThan(guard);
    }
  });

  it("reads Stripe's transfer list for the bounty before creating a transfer", () => {
    const list = v3Release.indexOf('stripe.transfers.list({ transfer_group: v3TransferGroup');
    const create = v3Release.indexOf('stripe.transfers.create(');
    expect(list).toBeGreaterThan(-1);
    expect(list).toBeLessThan(create);
    expect(v3Release.slice(list, create)).toContain('priorV3ReleaseTransfer(');
  });

  it('refuses a reversed prior transfer and releases the account lock', () => {
    const at = v3Release.indexOf("if (v3Prior.kind === 'reversed') {");
    expect(at).toBeGreaterThan(-1);
    const branch = v3Release.slice(at, v3Release.indexOf('409', at) + 3);
    expect(branch).toContain('finishAccountOperation(');
    expect(branch).toContain("code: 'transfer_reversed'");
    expect(at).toBeLessThan(v3Release.indexOf('stripe.transfers.create('));
  });

  it('does not create a transfer when Stripe already has one', () => {
    const adopt = v3Release.indexOf("v3Prior.kind === 'existing' ? v3Prior.transfer : null");
    expect(adopt).toBeGreaterThan(-1);
    const gate = v3Release.slice(adopt, v3Release.indexOf('stripe.transfers.create('));
    expect(gate).toContain('if (v3Transfer) {');
    expect(gate).toContain('} else {');
  });

  it('fails closed, without creating a transfer, when the listing cannot be read', () => {
    const at = v3Release.indexOf('} catch (listErr: any) {');
    expect(at).toBeGreaterThan(-1);
    const branch = v3Release.slice(at, v3Release.indexOf('503', at) + 3);
    expect(branch).toContain("code: 'stripe_unavailable'");
    expect(branch).not.toContain('transfers.create');
  });

  it('records the amount Stripe actually sent', () => {
    expect(v3Release).toContain('amount_cents: Number(v3Transfer.amount ?? v3HunterCents)');
  });

  it('raises a critical finding on both refusals, before replying', () => {
    const rowGuard = v3Release.indexOf('if (v3Funding.stripe_transfer_id) {');
    const rowBranch = v3Release.slice(rowGuard, v3Release.indexOf('409', rowGuard));
    expect(rowBranch).toContain("recordV3ReleaseFinding(supabaseAdmin, 'reversed'");
    expect(rowBranch.indexOf('recordV3ReleaseFinding(')).toBeLessThan(rowBranch.indexOf('return reply('));

    const listGuard = v3Release.indexOf("if (v3Prior.kind === 'reversed') {");
    const listBranch = v3Release.slice(listGuard, v3Release.indexOf('409', listGuard));
    expect(listBranch).toContain("recordV3ReleaseFinding(supabaseAdmin, 'reversed'");
    expect(listBranch.indexOf('recordV3ReleaseFinding(')).toBeLessThan(listBranch.indexOf('return reply('));
  });

  it('raises a finding when it adopts a transfer, and never on the newly-sent path', () => {
    const adopt = v3Release.indexOf("v3Prior.kind === 'existing' ? v3Prior.transfer : null");
    const create = v3Release.indexOf('stripe.transfers.create(');
    expect(v3Release.slice(adopt, create)).toContain("recordV3ReleaseFinding(supabaseAdmin, 'adopted'");
    const createBranch = v3Release.slice(create, v3Release.indexOf('// 4. Ledger.'));
    expect(createBranch).not.toContain('recordV3ReleaseFinding(');
  });

  it("writes an adopted transfer's split to the funding row, ledger metadata and response", () => {
    expect(v3Release).toContain('const v3Sent = v3ReleaseAmounts(v3Prior, v3AmountCents,');
    const capturing = v3Release.slice(v3Release.indexOf("state: 'capturing',"));
    expect(capturing.slice(0, 600)).toContain(
      'platform_fee_cents: v3Sent.feeCents, hunter_amount_cents: v3Sent.hunterCents'
    );
    expect(v3Release).toContain('platform_fee_cents: v3Sent.feeCents,\n              gross_amount_cents');
    expect(v3Release).toContain('platformFee: v3Sent.feeCents / 100');
    expect(v3Release).toContain('hunterAmount: v3Sent.hunterCents / 100');
    // Today's computation still decides what a new transfer sends.
    expect(v3Release).toContain('amount: v3HunterCents,\n                currency');
  });
});

describe('webhooks: transfer.created after the transfer was reversed', () => {
  const webhooks = fs.readFileSync(
    path.join(__dirname, '../../supabase/functions/webhooks/index.ts'),
    'utf8'
  );
  const start = webhooks.indexOf("case 'transfer.created': {");
  const block = webhooks.slice(start, webhooks.indexOf('\n      case ', start + 10));
  const v3 = block.slice(block.indexOf("purpose === 'bounty_release_v3'"), block.indexOf('// Phase 2 transfers'));

  it('acknowledges without confirming, instead of asking Stripe to retry', () => {
    const at = v3.indexOf('if (alreadyReversed) {');
    expect(at).toBeGreaterThan(-1);
    expect(v3).toContain(
      "v3Row?.state === 'capture_failed' && v3Row.stripe_transfer_id === transfer.id"
    );
    // Checked before the "not yet recorded → throw" branch, and it breaks.
    expect(at).toBeLessThan(v3.indexOf('if (awaitingRecord) {'));
    const brk = v3.indexOf('break;', at);
    expect(brk).toBeGreaterThan(at);
    const branch = v3.slice(at, brk);
    expect(branch).not.toContain('throw');
    expect(branch).not.toContain("state: 'released'");
  });
});
