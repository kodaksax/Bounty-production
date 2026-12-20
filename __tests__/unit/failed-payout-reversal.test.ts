/**
 * A failed payout must leave the money in exactly one place: the wallet.
 *
 * Staging, 2026-12-19: a $67 payout failed, the wallet was refunded, and the
 * $67 transfer stayed in the connected account, ready to be sent again.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  owesTransferReversal,
  refundedForFailedPayout,
  reverseFailedPayoutTransfer,
  settleOwedReversals,
  withoutPayoutOutcome,
  type FailedPayoutRow,
} from '../../supabase/functions/_shared/failed-payout-reversal';
import { decidePayoutEventAction } from '../../supabase/functions/_shared/payout-state';
import { findingSubject } from '../../supabase/functions/reconciliation/reconciliation-logic';

type Row = FailedPayoutRow & { user_id: string; type: string };

const failedRow = (over: Partial<Row> = {}): Row => ({
  id: 'tx1',
  user_id: 'u1',
  type: 'withdrawal',
  status: 'failed',
  stripe_transfer_id: 'tr_1',
  stripe_payout_status: null,
  metadata: { payout_status: 'failed', payout_failure_code: 'insufficient_funds' },
  ...over,
});

/** Just enough of the query builder: eq, not-null, select, update, maybeSingle. */
function fakeDb(rows: Row[], opts: { failUpdate?: boolean; failSelect?: boolean } = {}) {
  return {
    from() {
      const filters: ((r: any) => boolean)[] = [];
      let patch: Record<string, unknown> | null = null;
      const run = () => {
        if (patch ? opts.failUpdate : opts.failSelect) {
          return { data: null, error: { message: 'db down' } };
        }
        const hit = rows.filter(r => filters.every(f => f(r)));
        if (patch) hit.forEach(r => Object.assign(r, patch));
        return { data: hit.map(r => ({ ...r })), error: null };
      };
      const q: any = {
        select: () => q,
        update: (p: Record<string, unknown>) => ((patch = p), q),
        eq: (k: string, v: unknown) => (filters.push(r => r[k] === v), q),
        not: (k: string) => (filters.push(r => r[k] != null), q),
        maybeSingle: async () => {
          const { data, error } = run();
          return { data: data?.[0] ?? null, error };
        },
        then: (ok: any, bad: any) => Promise.resolve(run()).then(ok, bad),
      };
      return q;
    },
  };
}

/** Holds real balances, and refuses what Stripe refuses. */
function fakeStripe(amount = 6700, available = amount, amount_reversed = 0) {
  const s = {
    transfer: { id: 'tr_1', amount, amount_reversed },
    available,
    keys: [] as string[],
    transfers: {
      retrieve: async () => ({ ...s.transfer }),
      createReversal: async (_id: string, p: { amount: number }, o: { idempotencyKey: string }) => {
        s.keys.push(o.idempotencyKey);
        if (p.amount > s.transfer.amount - s.transfer.amount_reversed) {
          throw { code: 'amount_too_large', message: 'more than is left' };
        }
        if (p.amount > s.available) {
          throw { code: 'balance_insufficient', message: 'Insufficient funds' };
        }
        s.transfer.amount_reversed += p.amount;
        s.available -= p.amount;
        return { id: `trr_${s.keys.length}` };
      },
    },
  };
  return s;
}

describe('reversing the transfer behind a failed payout', () => {
  test('takes the whole transfer back and records it', async () => {
    const row = failedRow();
    const stripe = fakeStripe();
    const result = await reverseFailedPayoutTransfer(fakeDb([row]), stripe, row);
    expect(result).toEqual({ state: 'reversed', reversalId: 'trr_1', amountCents: 6700 });
    expect(stripe.available).toBe(0);
    expect(row.metadata).toMatchObject({ reversed_transfer_id: 'tr_1', payout_status: 'failed' });
    expect(row.stripe_payout_status).toBe('failed');
  });

  test('a duplicate delivery takes nothing more', async () => {
    const row = failedRow();
    const db = fakeDb([row]);
    const stripe = fakeStripe(6700, 20000);
    await reverseFailedPayoutTransfer(db, stripe, row);
    expect(await reverseFailedPayoutTransfer(db, stripe, row)).toEqual({ state: 'not_owed' });
    expect(stripe.available).toBe(13300);
  });

  test('two deliveries at once take it back once', async () => {
    const row = failedRow();
    const db = fakeDb([row]);
    const stripe = fakeStripe(6700, 20000);
    const stale = { ...row };
    await Promise.all([
      reverseFailedPayoutTransfer(db, stripe, stale),
      reverseFailedPayoutTransfer(db, stripe, stale),
    ]);
    expect(stripe.transfer.amount_reversed).toBe(6700);
    expect(stripe.available).toBe(13300);
  });

  test('takes back only what a partial reversal left', async () => {
    const row = failedRow();
    const stripe = fakeStripe(6700, 4700, 2000);
    const result = await reverseFailedPayoutTransfer(fakeDb([row]), stripe, row);
    expect(result).toMatchObject({ state: 'reversed', amountCents: 4700 });
    expect(stripe.transfer.amount_reversed).toBe(6700);
  });

  test('one already reversed in the Dashboard is only recorded', async () => {
    const row = failedRow();
    const stripe = fakeStripe(6700, 0, 6700);
    const result = await reverseFailedPayoutTransfer(fakeDb([row]), stripe, row);
    expect(result).toEqual({ state: 'reversed', reversalId: null, amountCents: 0 });
    expect(stripe.keys).toEqual([]);
    expect(owesTransferReversal(row)).toBe(false);
  });

  test('stays owed when the account cannot cover it, then finishes later', async () => {
    const row = failedRow();
    const db = fakeDb([row]);
    const stripe = fakeStripe(6700, 0);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_797_707_142_000);
    expect(await reverseFailedPayoutTransfer(db, stripe, row)).toMatchObject({
      state: 'owed',
      code: 'balance_insufficient',
    });
    expect(owesTransferReversal(row)).toBe(true);
    stripe.available = 6700;
    now.mockReturnValue(1_797_707_142_000 + 3_600_000);
    expect(await reverseFailedPayoutTransfer(db, stripe, row)).toMatchObject({ state: 'reversed' });
    // Stripe replays a refusal for the same key, so the retry needs a new one.
    expect(new Set(stripe.keys).size).toBe(2);
    now.mockRestore();
  });

  test('reversed but not recorded: the next try records it and moves nothing', async () => {
    const row = failedRow();
    const stripe = fakeStripe(6700, 20000);
    expect(
      await reverseFailedPayoutTransfer(fakeDb([row], { failUpdate: true }), stripe, row)
    ).toMatchObject({ state: 'owed' });
    expect(await reverseFailedPayoutTransfer(fakeDb([row]), stripe, row)).toMatchObject({
      state: 'reversed',
      amountCents: 0,
    });
    expect(stripe.available).toBe(13300);
  });
});

describe('which withdrawals owe a reversal', () => {
  test.each([
    ['connect-native payout', { metadata: { payout_status: 'failed', connect_native: true } }],
    ['no transfer', { stripe_transfer_id: null }],
    ['still pending', { status: 'pending' }],
    ['settled by hand', { status: 'manually_paid' }],
    ['transfer failure, not a payout failure', { metadata: { transfer_status: 'failed' } }],
  ] as [string, Partial<Row>][])('%s: none', (_name, over) => {
    expect(owesTransferReversal(failedRow(over))).toBe(false);
  });

  test('a canceled payout does', () => {
    expect(owesTransferReversal(failedRow({ metadata: { payout_status: 'canceled' } }))).toBe(true);
  });

  test('a retry that fails again owes its own new transfer', () => {
    const row = failedRow({
      stripe_transfer_id: 'tr_2',
      metadata: { payout_status: 'failed', reversed_transfer_id: 'tr_1' },
    });
    expect(owesTransferReversal(row)).toBe(true);
  });

  test('transfer.reversed sees the wallet was already refunded, before and after recording', () => {
    expect(refundedForFailedPayout(failedRow())).toBe(true);
    expect(
      refundedForFailedPayout(
        failedRow({ metadata: { payout_status: 'failed', reversed_transfer_id: 'tr_1' } })
      )
    ).toBe(true);
    // A completed withdrawal that gets reversed still needs its refund.
    expect(refundedForFailedPayout(failedRow({ status: 'completed', metadata: {} }))).toBe(false);
  });
});

describe('a retried withdrawal that fails a second time', () => {
  const decide = (metadata: Record<string, unknown>) =>
    decidePayoutEventAction({
      outcome: 'failed',
      row: { id: 'tx1', status: 'pending', amount: -67, metadata, stripePayoutStatus: null },
    });

  test('is refunded again once the old outcome is dropped', () => {
    const old = { payout_status: 'failed', payout_id: 'po_1', retry_count: 1 };
    expect(decide(old)).toEqual({ kind: 'noop', reason: 'already_refunded' }); // the bug
    expect(withoutPayoutOutcome(old)).toEqual({ retry_count: 1 });
    expect(decide(withoutPayoutOutcome(old))).toMatchObject({ kind: 'fail', refundAmount: 67 });
  });
});

describe('before any new money leaves', () => {
  test('finishes what is owed', async () => {
    const row = failedRow();
    expect(await settleOwedReversals(fakeDb([row]), fakeStripe(), 'u1')).toEqual({
      ok: true,
      reversed: 1,
    });
  });

  test('refuses when it cannot', async () => {
    expect(await settleOwedReversals(fakeDb([failedRow()]), fakeStripe(6700, 0), 'u1')).toMatchObject({
      ok: false,
      transactionId: 'tx1',
      code: 'balance_insufficient',
    });
  });

  test('refuses when it cannot tell', async () => {
    const db = fakeDb([failedRow()], { failSelect: true });
    expect(await settleOwedReversals(db, fakeStripe(), 'u1')).toMatchObject({
      ok: false,
      code: 'lookup_failed',
    });
  });

  test("ignores other people's withdrawals", async () => {
    const db = fakeDb([failedRow({ user_id: 'u2' })]);
    expect(await settleOwedReversals(db, fakeStripe(), 'u1')).toEqual({ ok: true, reversed: 0 });
  });
});

// The handlers are wired into Deno.serve with live clients, so, like
// withdrawal-payout-integrity.test.ts, these check the shipped source.
describe('wiring', () => {
  const read = (f: string) =>
    fs.readFileSync(path.join(__dirname, '../../supabase/functions', f), 'utf8');
  const connect = read('connect/index.ts');
  const webhooks = read('webhooks/index.ts');

  test('every route that sends money checks first, before reserving any', () => {
    for (const kind of ['legacy_withdrawal', 'legacy_instant', 'withdrawal_retry', 'native_payout']) {
      const reserve = connect.indexOf(`'${kind}'`);
      expect(reserve).toBeGreaterThan(-1);
      const gate = connect.lastIndexOf('await blockOnOwedReversal(', reserve);
      expect(gate).toBeGreaterThan(-1);
      expect(connect.slice(gate, reserve)).not.toContain('transfers.create(');
    }
    expect(connect.match(/await blockOnOwedReversal\(/g)).toHaveLength(4);
    const admin = read('admin-withdrawals/index.ts');
    expect(admin.indexOf('await settleOwedReversals(')).toBeLessThan(
      admin.indexOf('stripe.transfers.create(')
    );
  });

  test('transfer.reversed returns before the code that credits the wallet', () => {
    const handler = webhooks.slice(webhooks.indexOf('async function handleTransferSetback('));
    const guard = handler.indexOf('if (refundedForFailedPayout(existingTx))');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(handler.indexOf("rpc('update_earned_balance'"));
  });

  test('the wallet is refunded before the transfer is taken back', () => {
    const handler = webhooks.slice(webhooks.indexOf('async function handleUndeliveredPayout('));
    expect(handler.indexOf("rpc('fail_legacy_withdrawal'")).toBeLessThan(
      handler.indexOf('await reverseFailedPayoutTransfer(')
    );
  });

  test('reconciliation keeps one open finding per withdrawal', () => {
    expect(
      findingSubject('failed_payout_transfer_not_reversed', { transactionId: 'tx1' })
    ).toBe('tx1');
  });
});
