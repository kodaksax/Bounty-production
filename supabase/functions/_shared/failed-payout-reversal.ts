// Taking back the Transfer behind a payout that never arrived.
//
// A standard or instant withdrawal is two hops: a platform Transfer into the
// hunter's connected account, then a Payout from there to the bank. When the
// Payout fails, Stripe returns the money to the CONNECTED account, and our
// webhook credits the wallet. Unless the Transfer is reversed as well, the same
// money exists twice, and the next withdrawal sends a second Transfer.
//
// Rules:
//   - Only a withdrawal whose wallet refund is already recorded is reversed.
//   - A row is settled once `metadata.reversed_transfer_id` names its CURRENT
//     stripe_transfer_id. Storing the id rather than a flag means a retried
//     withdrawal, which gets a new Transfer, is not mistaken for settled.
//   - The amount is always what Stripe says is left, so repeats and concurrent
//     callers cannot take back more than was sent.
//   - Connect-native payouts spend money already in the account. There is no
//     Transfer of ours to reverse.
//
// No Deno APIs, and both clients are arguments, so jest can run all of it.

export interface FailedPayoutRow {
  id: string;
  status?: string | null;
  stripe_transfer_id?: string | null;
  stripe_payout_status?: string | null;
  metadata?: Record<string, unknown> | null;
}

interface TransferView {
  id: string;
  amount: number;
  amount_reversed?: number | null;
}

// deno-lint-ignore no-explicit-any
type Db = any;
// The functions import two different Stripe builds; only these calls are used.
// deno-lint-ignore no-explicit-any
type StripeLike = any;

export const FAILED_PAYOUT_COLUMNS =
  'id, status, stripe_transfer_id, stripe_payout_status, metadata';

export type ReversalResult =
  | { state: 'not_owed' }
  | { state: 'reversed'; reversalId: string | null; amountCents: number }
  | { state: 'owed'; code: string; message: string };

const UNDELIVERED = ['failed', 'canceled'];

/** 'failed' / 'canceled' when the payout outcome, and so the wallet refund, is on the row. */
function undeliveredOutcome(row: FailedPayoutRow): string | null {
  if (row.status !== 'failed') return null;
  for (const value of [row.metadata?.payout_status, row.stripe_payout_status]) {
    if (typeof value === 'string' && UNDELIVERED.includes(value)) return value;
  }
  return null;
}

/**
 * The wallet has already been credited for this withdrawal because its payout
 * failed. A later transfer.reversed must not credit it again.
 */
export function refundedForFailedPayout(row: FailedPayoutRow): boolean {
  return undeliveredOutcome(row) !== null && row.metadata?.connect_native !== true;
}

/** The wallet was credited, and the Transfer behind it has not been taken back. */
export function owesTransferReversal(row: FailedPayoutRow): boolean {
  return (
    refundedForFailedPayout(row) &&
    !!row.stripe_transfer_id &&
    row.metadata?.reversed_transfer_id !== row.stripe_transfer_id
  );
}

/**
 * Payout-outcome fields that belong to the attempt that failed. Drop them when
 * a withdrawal is retried: left in place, a second failure reads as "already
 * refunded" and the hunter never gets the money back.
 */
export function withoutPayoutOutcome(
  metadata: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  const {
    payout_status: _status,
    payout_failure_code: _code,
    payout_failure_message: _message,
    payout_id: _id,
    payout_creation_failed: _creation,
    ...rest
  } = metadata ?? {};
  return rest;
}

/** Records that nothing of this Transfer is left in the connected account. */
export async function recordTransferReversed(
  db: Db,
  row: FailedPayoutRow,
  reversalId: string | null
): Promise<void> {
  const { data: fresh, error: readError } = await db
    .from('wallet_transactions')
    .select(FAILED_PAYOUT_COLUMNS)
    .eq('id', row.id)
    .maybeSingle();
  if (readError) throw readError;
  // Retried or settled by hand meanwhile: this Transfer is no longer the row's.
  if (!fresh || !owesTransferReversal(fresh) || fresh.stripe_transfer_id !== row.stripe_transfer_id) {
    return;
  }
  const { error } = await db
    .from('wallet_transactions')
    .update({
      // The outcome column is what lets a hunter replace the payout account,
      // so it is written only now that the account no longer holds our money.
      stripe_payout_status: undeliveredOutcome(fresh),
      metadata: {
        ...(fresh.metadata ?? {}),
        reversed_transfer_id: fresh.stripe_transfer_id,
        reversed_transfer_at: new Date().toISOString(),
        ...(reversalId ? { payout_failure_reversal_id: reversalId } : {}),
      },
    })
    .eq('id', row.id)
    .eq('status', 'failed')
    .eq('stripe_transfer_id', fresh.stripe_transfer_id);
  if (error) throw error;
}

/**
 * Takes back whatever is left of the Transfer. Safe to repeat and to run
 * concurrently. Never throws: 'owed' means try again later.
 */
export async function reverseFailedPayoutTransfer(
  db: Db,
  stripe: StripeLike,
  row: FailedPayoutRow
): Promise<ReversalResult> {
  if (!owesTransferReversal(row)) return { state: 'not_owed' };
  const transferId = row.stripe_transfer_id as string;
  try {
    const transfer: TransferView = await stripe.transfers.retrieve(transferId);
    const already = Number(transfer.amount_reversed ?? 0);
    const remaining = Number(transfer.amount) - already;
    let reversalId: string | null = null;
    if (remaining > 0) {
      // Stripe replays a key's first answer, refusals included, for a day. The
      // hour lets a refused reversal be retried; the amount is what prevents
      // taking the money twice, because Stripe rejects more than is left.
      const hour = Math.floor(Date.now() / 3_600_000);
      const reversal = await stripe.transfers.createReversal(
        transferId,
        {
          amount: remaining,
          metadata: { transaction_id: row.id, reason: 'payout_not_delivered' },
        },
        { idempotencyKey: `payout_failed_reversal_${transferId}_${already}_${hour}` }
      );
      reversalId = reversal.id;
    }
    await recordTransferReversed(db, row, reversalId);
    return { state: 'reversed', reversalId, amountCents: Math.max(remaining, 0) };
  } catch (e) {
    const err = e as { code?: string; type?: string; message?: string };
    return {
      state: 'owed',
      code: err?.code ?? err?.type ?? 'unknown',
      message: err?.message ?? 'unknown',
    };
  }
}

export type OwedReversalsResult =
  | { ok: true; reversed: number }
  | { ok: false; transactionId: string | null; code: string; message: string };

/**
 * Runs before any new money leaves for this user. Finishes every reversal still
 * owed, and reports failure if even one cannot be finished: sending a second
 * Transfer while the first is outstanding is the loss this module prevents.
 */
export async function settleOwedReversals(
  db: Db,
  stripe: StripeLike,
  userId: string
): Promise<OwedReversalsResult> {
  const { data, error } = await db
    .from('wallet_transactions')
    .select(FAILED_PAYOUT_COLUMNS)
    .eq('user_id', userId)
    .eq('type', 'withdrawal')
    .eq('status', 'failed')
    .not('stripe_transfer_id', 'is', null);
  if (error) {
    return { ok: false, transactionId: null, code: 'lookup_failed', message: error.message ?? 'unknown' };
  }
  let reversed = 0;
  for (const row of (data ?? []) as FailedPayoutRow[]) {
    const result = await reverseFailedPayoutTransfer(db, stripe, row);
    if (result.state === 'owed') {
      return { ok: false, transactionId: row.id, code: result.code, message: result.message };
    }
    if (result.state === 'reversed') reversed++;
  }
  return { ok: true, reversed };
}
