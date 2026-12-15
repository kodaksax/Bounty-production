// lib/admin/withdrawalPreview.ts - who and how much, before a withdrawal
// recovery action runs (FIN-14).
//
// The confirm sheet used to say "$X on this user's balance" with only a pasted
// UUID. It now names the person, the withdrawal amount, their balance now and
// the balance the action leaves. The server functions (admin-withdrawals) are
// unchanged; this is a read.
import { supabase } from '../supabase';
import { adminDataClient } from './adminDataClient';

export type RecoveryAction = 'force_retry' | 'mark_settled' | 'reverse_transfer' | 'adjust';

export const RECOVERY_ACTION_LABELS: Record<RecoveryAction, string> = {
  force_retry: 'Retry the payout',
  mark_settled: 'Mark as paid outside the app',
  reverse_transfer: 'Reverse the Stripe transfer',
  adjust: 'Adjust the balance',
};

export function isRecoveryAction(v: unknown): v is RecoveryAction {
  return v === 'force_retry' || v === 'mark_settled' || v === 'reverse_transfer' || v === 'adjust';
}

export interface WithdrawalPreview {
  transactionId: string;
  userId: string | null;
  /** "@name", or the id with why the name is missing. */
  who: string;
  amount: number | null;
  status: string | null;
  balanceNow: number | null;
  stripeTransferId: string | null;
  /** Set when a read failed; the fields above say "couldn't check". */
  problem?: string;
}

/**
 * The in-app balance an action leaves, or null when it can't be known.
 * - force_retry: the retry reserves the withdrawal amount from the balance
 *   (retry_failed_withdrawal); if Stripe then refuses, it is put back.
 * - mark_settled: only the optional balance adjustment changes the balance.
 * - reverse_transfer: pulls money back from the helper's Stripe balance to the
 *   platform; the in-app balance does not move (the row is already manually_paid).
 */
export function resultingBalance(
  action: Exclude<RecoveryAction, 'adjust'>,
  balanceNow: number | null,
  amount: number | null,
  adjustment = 0
): number | null {
  if (balanceNow == null) return null;
  if (action === 'force_retry') return amount == null ? null : round2(balanceNow - amount);
  if (action === 'mark_settled') return round2(balanceNow + (Number.isFinite(adjustment) ? adjustment : 0));
  return round2(balanceNow);
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function money(n: number | null | undefined): string {
  if (n == null) return "Couldn't check";
  return `${n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}`;
}

export async function previewWithdrawal(transactionId: string): Promise<WithdrawalPreview> {
  const id = transactionId.trim();
  const base: WithdrawalPreview = {
    transactionId: id,
    userId: null,
    who: `${id} (couldn't check who)`,
    amount: null,
    status: null,
    balanceNow: null,
    stripeTransferId: null,
  };
  // wallet_transactions_select_admin lets an admin read any ledger row.
  const { data: tx, error } = await supabase
    .from('wallet_transactions')
    .select('id, user_id, type, amount, status, stripe_transfer_id')
    .eq('id', id)
    .maybeSingle();
  if (error) return { ...base, problem: `Couldn't check the withdrawal: ${error.message}` };
  if (!tx) return { ...base, who: `${id} (no such transaction)`, problem: 'No transaction has this id.' };
  const row = tx as { user_id: string | null; type: string; amount: number; status: string; stripe_transfer_id: string | null };
  const out: WithdrawalPreview = {
    ...base,
    userId: row.user_id,
    who: row.user_id ? `${row.user_id} (couldn't check name)` : 'No account (deleted)',
    amount: Math.abs(Number(row.amount)),
    status: row.status,
    stripeTransferId: row.stripe_transfer_id,
    problem: row.type === 'withdrawal' ? undefined : `This is a ${row.type} row, not a withdrawal.`,
  };
  if (!row.user_id) return out;
  try {
    const profile = await adminDataClient.fetchAdminUserById(row.user_id);
    if (profile) {
      out.who = `@${profile.username}`;
      out.balanceNow = Number(profile.balance ?? 0);
    } else {
      out.who = `${row.user_id} (no account found)`;
    }
  } catch {
    /* keep "couldn't check" */
  }
  return out;
}
