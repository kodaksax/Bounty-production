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
