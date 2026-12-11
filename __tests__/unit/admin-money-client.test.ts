/**
 * Money section client (FIN-12/14/15): mapping, "couldn't check" reads, Stripe
 * link-outs, CSV safety, and the balance a recovery action leaves.
 */
const mockRpc = jest.fn();
jest.mock('../../lib/supabase', () => ({ supabase: { rpc: (...a: unknown[]) => mockRpc(...a) } }));
jest.mock('../../lib/admin/adminDataClient', () => ({ adminDataClient: {} }));

import {
  heldReasonLabel,
  mapHeld,
  mapPayout,
  mapRelease,
  mapSummary,
  moneyClient,
  stripeLink,
  toCsv,
} from '../../lib/admin/moneyClient';
import { resultingBalance } from '../../lib/admin/withdrawalPreview';

beforeEach(() => mockRpc.mockReset());

describe('reads', () => {
  test('an RPC error is a failed read, never an empty list', async () => {
    mockRpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } });
    const r = await moneyClient.held('external');
    expect(r).toEqual({ ok: false, error: 'permission denied' });
  });

  test('a thrown network error is a failed read too', async () => {
    mockRpc.mockRejectedValue(new Error('offline'));
    expect(await moneyClient.releases('all')).toEqual({ ok: false, error: 'offline' });
  });

  test('held passes the class and maps rows', async () => {
    mockRpc.mockResolvedValue({
      data: [{ bounty_id: 'b1', held: '25.00', reason: 'wallet_escrow_held', architecture: 'v1', days_held: 3, needs_refund_decision: true, refund_decision_reason: 'Job ended (cancelled) with money still held' }],
      error: null,
    });
    const r = await moneyClient.held('internal');
    expect(mockRpc).toHaveBeenCalledWith('admin_money_held', { p_class: 'internal' });
    expect(r.ok && r.data[0]).toMatchObject({ bountyId: 'b1', held: 25, daysHeld: 3, needsRefundDecision: true });
  });
});

describe('summary', () => {
  test('each part that failed on the server says so instead of reading as 0', () => {
    const s = mapSummary({
      held: { ok: true, total: 71, bounties: 5, bounties_with_money: 5 },
      liquidity: { ok: false, error: 'relation missing' },
      fee: { ok: true, expected_rate: 0.08, checked: 20, at_expected: 15, below: 5, above: 0, missing: 0, min_rate: 0.05, max_rate: 0.08 },
    });
    expect(s.held).toEqual({ ok: true, data: { total: 71, bounties: 5, bountiesWithMoney: 5 } });
    expect(s.liquidity).toEqual({ ok: false, error: 'relation missing' });
    expect(s.fee.ok && s.fee.data.below).toBe(5);
  });

  test('a missing Stripe snapshot is kept apart from a $0 balance', () => {
    const s = mapSummary({
      liquidity: { ok: true, stripe: null, stripe_error: 'no platform balance snapshot', wallets: { external: { balance: 55.36, withdrawable: 40, accounts: 3 } } },
    });
    expect(s.liquidity.ok && s.liquidity.data.stripe).toBeNull();
    expect(s.liquidity.ok && s.liquidity.data.stripeError).toBe('no platform balance snapshot');
    expect(s.liquidity.ok && s.liquidity.data.wallets.external?.balance).toBe(55.36);
  });
});

describe('rows', () => {
  test('a $10 release at 8% reads as $9.20 released, $0.80 fee', () => {
    const r = mapRelease({ architecture: 'v1', row_id: 'w1', gross: '10.00', fee: '0.8', net: '9.20', fee_rate: '0.0800', fee_expected: true, release_verified: true, release_proof: 'wallet_release', status: 'completed', created_at: '2026-12-11T00:00:00Z' });
    expect(r).toMatchObject({ gross: 10, fee: 0.8, net: 9.2, feeRate: 0.08, feeExpected: true, releaseVerified: true });
  });

  test('payout actions come from the server, not from the client', () => {
    const p = mapPayout({ transaction_id: 't1', amount: '38', status: 'failed', can_force_retry: true, can_mark_settled: true, can_reverse_transfer: false, open_findings: 2, created_at: 'x' });
    expect(p).toMatchObject({ canForceRetry: true, canMarkSettled: true, canReverseTransfer: false, openFindings: 2 });
  });

  test('held without a needs-refund flag is not labelled', () => {
    expect(mapHeld({ bounty_id: 'b', held: 1, reason: 'wallet_escrow_held' }).needsRefundDecision).toBe(false);
  });

  test('held reasons read in plain words', () => {
    expect(heldReasonLabel('wallet_escrow_held')).toBe('Wallet escrow');
    expect(heldReasonLabel('stripe_payment_release_pending')).toMatch(/Stripe hasn’t confirmed/);
    expect(heldReasonLabel('stripe_payment_failed')).toMatch(/reversed/);
  });
});

describe('Stripe link-outs', () => {
  const base = 'https://dashboard.stripe.com/test';
  test.each([
    ['pi_123', `${base}/payments/pi_123`],
    ['ch_123', `${base}/payments/ch_123`],
    ['tr_123', `${base}/connect/transfers/tr_123`],
    ['dp_123', `${base}/disputes/dp_123`],
  ])('%s', (id, url) => expect(stripeLink(id, { base })).toBe(url));

  test('a payout needs its connected account', () => {
    expect(stripeLink('po_1', { base })).toBeNull();
    expect(stripeLink('po_1', { base, account: 'acct_9' })).toBe(`${base}/connect/accounts/acct_9/payouts/po_1`);
  });

  test('unknown or empty ids have no link', () => {
    expect(stripeLink('pi_fin05_staging_test', { base })).toContain('/payments/');
    expect(stripeLink(null, { base })).toBeNull();
    expect(stripeLink('wallet-row-uuid', { base })).toBeNull();
  });
});

describe('CSV', () => {
  const cols = [
    { header: 'name', value: (r: { name: string; n: number | null }) => r.name },
    { header: 'n', value: (r: { name: string; n: number | null }) => r.n },
  ];
  test('quotes commas, quotes and newlines', () => {
    expect(toCsv([{ name: 'a, "b"\nc', n: 1 }], cols)).toBe('name,n\r\n"a, ""b""\nc",1\r\n');
  });
  test('a cell that looks like a formula is neutralised; negative numbers are not', () => {
    const out = toCsv([{ name: '=HYPERLINK("x")', n: -5 }, { name: '@SUM(A1)', n: null }], cols);
    expect(out).toContain(`"'=HYPERLINK(""x"")",-5`);
    expect(out).toContain(`'@SUM(A1),`);
  });
});

describe('recovery: balance after', () => {
  test('a retry takes the amount from the balance first', () => {
    expect(resultingBalance('force_retry', 50, 38)).toBe(12);
  });
  test('marking paid outside only applies the adjustment', () => {
    expect(resultingBalance('mark_settled', 50, 38)).toBe(50);
    expect(resultingBalance('mark_settled', 50, 38, -38)).toBe(12);
  });
  test('a reversal leaves the in-app balance alone', () => {
    expect(resultingBalance('reverse_transfer', 50, 38)).toBe(50);
  });
  test("an unknown balance stays unknown", () => {
    expect(resultingBalance('force_retry', null, 38)).toBeNull();
    expect(resultingBalance('force_retry', 50, null)).toBeNull();
  });
});
