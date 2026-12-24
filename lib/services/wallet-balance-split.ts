/**
 * Two wallet balances (supabase/migrations/20261203120000_wallet_two_balances.sql).
 *
 *   balance               everything the user can spend in the app
 *   withdrawableBalance   the part earned from completed bounties; the only
 *                         part that can be cashed out to a bank
 *   cashOutAvailable      withdrawableBalance less any dispute hold
 *   refundableToCard      unspent money the user added, which can go back to
 *                         the card it came from (0 on suspended/banned accounts)
 *
 * The server decides all four (GET /wallet/balance). This module parses them,
 * calls POST /wallet/refund-to-card, and holds the user-facing copy. The copy
 * never names the fraud rules.
 */
import { FINANCIAL_API_BASE_URL } from '../config/api';
import { supabase } from '../supabase';
import { fetchWithTimeout } from '../utils/fetch-with-timeout';
import { analyticsService } from './analytics-service';

export interface WalletBalanceSplit {
  withdrawableBalance: number;
  cashOutAvailable: number;
  refundableToCard: number;
}

export const EMPTY_BALANCE_SPLIT: WalletBalanceSplit = {
  withdrawableBalance: 0,
  cashOutAvailable: 0,
  refundableToCard: 0,
};

const money = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
};

/** Reads the split from a GET /wallet/balance body. An older server sends none: all 0. */
export function parseBalanceSplit(body: unknown): WalletBalanceSplit {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const withdrawableBalance = money(b.withdrawableBalance);
  return {
    withdrawableBalance,
    cashOutAvailable: b.cashOutAvailable === undefined ? withdrawableBalance : money(b.cashOutAvailable),
    refundableToCard: money(b.refundableToCard),
  };
}

// ─── Copy ────────────────────────────────────────────────────────────────────

export const WALLET_COPY = {
  cashOutLabel: 'Available to cash out',
  walletBalanceLabel: 'Wallet balance',
  topUpNote:
    'Money you add is for posting bounties. Only money you earn can be cashed out. If you need money you added and never spent back on your card, contact support.',
  refundAction: 'Need unspent money back? Contact support',
} as const;

const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * The one line the withdraw screen shows when part of the wallet cannot be
 * cashed out. null when everything in the wallet can be.
 */
export function cashOutExplanation(walletBalance: number, cashOut: number): string | null {
  const balance = money(walletBalance);
  const available = money(cashOut);
  if (available >= balance) return null;
  return `${usd(balance - available)} of your wallet can't be cashed out: only money you earn from completed bounties can. You can spend it on bounties, or contact support to get money you added and never spent back on your card.`;
}

// ─── Analytics ───────────────────────────────────────────────────────────────

/**
 * The signed-in user's withdrawable balance, read after a wallet change, for
 * the `withdrawable_balance_after` event property. Never throws; null if it
 * could not be read in time.
 */
export async function readWithdrawableBalanceAfter(timeoutMs = 2000): Promise<number | null> {
  try {
    const read = (async () => {
      const { data: sessionData } = await supabase.auth.getSession();
      const userId = sessionData?.session?.user?.id;
      if (!userId) return null;
      const { data, error } = await supabase
        .from('profiles')
        .select('withdrawable_balance')
        .eq('id', userId)
        .maybeSingle();
      if (error || !data) return null;
      const v = Number((data as { withdrawable_balance?: unknown }).withdrawable_balance);
      return Number.isFinite(v) ? v : null;
    })();
    const timeout = new Promise<null>(resolve => setTimeout(() => resolve(null), timeoutMs));
    return await Promise.race([read, timeout]);
  } catch {
    return null;
  }
}

/** Spread into a wallet event's properties. */
export async function withdrawableAfterProps(): Promise<{ withdrawable_balance_after: number | null }> {
  return { withdrawable_balance_after: await readWithdrawableBalanceAfter() };
}

// ─── Return unspent money to card ────────────────────────────────────────────

export const WALLET_REFUND_TO_CARD_FLOW = 'wallet_refund_to_card' as const;

export interface RefundToCardResult {
  refundedAmount: number;
  pendingAmount: number;
  failedAmount: number;
  supportAmount: number;
  newBalance: number | null;
  withdrawableBalance: number | null;
}

export class RefundToCardError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

/** What to tell the user after a refund-to-card request. */
export function describeRefundToCard(r: RefundToCardResult): string {
  const parts: string[] = [];
  const sent = r.refundedAmount + r.pendingAmount;
  if (sent > 0) {
    parts.push(`${usd(sent)} is on its way back to your card. Card refunds usually show up in 5–10 business days.`);
  }
  if (r.failedAmount > 0) {
    parts.push(`${usd(r.failedAmount)} couldn't be sent to your card and is still in your wallet.`);
  }
  if (r.supportAmount > 0) {
    parts.push(`${usd(r.supportAmount)} came from older payments, so our support team will send it back. It stays in your wallet until then.`);
  }
  return parts.join(' ') || 'Nothing was returned.';
}

/**
 * POST /wallet/refund-to-card. amount in dollars; omit for all unspent added
 * money. Emits payment_initiated / payment_completed / payment_failed with
 * flow 'wallet_refund_to_card'.
 */
export async function refundUnspentToCard(amount?: number): Promise<RefundToCardResult> {
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData?.session?.access_token;
  if (!token) throw new RefundToCardError('Please sign in again.', 'authentication_required');

  void analyticsService
    .trackEvent('payment_initiated', {
      flow: WALLET_REFUND_TO_CARD_FLOW,
      ...(typeof amount === 'number' ? { amount } : {}),
      currency: 'usd',
    })
    .catch(() => {});

  let body: any = null;
  try {
    const res = await fetchWithTimeout(`${FINANCIAL_API_BASE_URL}/wallet/refund-to-card`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(typeof amount === 'number' ? { amount } : {}),
      // Never resend a money request: a second request would reserve again.
      retries: 0,
      // One Stripe refund per deposit happens inside this request.
      timeout: 30000,
    });
    body = await res.json().catch(() => null);
    if (!res.ok) {
      throw new RefundToCardError(
        typeof body?.error === 'string' ? body.error : 'Could not return the money to your card. Please try again.',
        typeof body?.code === 'string' ? body.code : `http_${res.status}`
      );
    }
  } catch (err) {
    const e = err instanceof RefundToCardError ? err : new RefundToCardError('Could not reach the server. Please try again.', 'network_error');
    void analyticsService
      .trackEvent('payment_failed', {
        // Literal so payment-failed-flow-contract can check it is a PaymentFlow.
        flow: 'wallet_refund_to_card',
        stage: 'refund_to_card',
        error_code: e.code,
        ...(await withdrawableAfterProps()),
      })
      .catch(() => {});
    throw e;
  }

  const result: RefundToCardResult = {
    refundedAmount: money(body?.refundedAmount),
    pendingAmount: money(body?.pendingAmount),
    failedAmount: money(body?.failedAmount),
    supportAmount: money(body?.supportAmount),
    newBalance: typeof body?.newBalance === 'number' ? body.newBalance : null,
    withdrawableBalance: typeof body?.withdrawableBalance === 'number' ? body.withdrawableBalance : null,
  };

  // One event name per call: payment_failed must be a literal emit with its
  // flow (payment-failed-flow-contract rejects a name chosen at runtime).
  // Rounded to cents: 15 + 5.01 is 20.009999999999998 in floating point.
  const sentAmount = Math.round((result.refundedAmount + result.pendingAmount) * 100) / 100;
  const outcomeProps = {
    amount: sentAmount,
    failed_amount: result.failedAmount,
    support_amount: result.supportAmount,
    currency: 'usd',
    withdrawable_balance_after: result.withdrawableBalance,
  };
  if (sentAmount > 0) {
    void analyticsService
      .trackEvent('payment_completed', { flow: WALLET_REFUND_TO_CARD_FLOW, ...outcomeProps })
      .catch(() => {});
  } else {
    void analyticsService
      .trackEvent('payment_failed', {
        flow: 'wallet_refund_to_card',
        ...outcomeProps,
        stage: 'refund_to_card',
        error_code: 'nothing_refunded',
      })
      .catch(() => {});
  }

  return result;
}
