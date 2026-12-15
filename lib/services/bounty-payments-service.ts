/**
 * Bounty Payments Service (Phase 2 — Stripe-native per-bounty escrow)
 *
 * Thin client for the `bounty-payments` edge function. This is the version-2
 * payment path where the poster's card is charged directly via a PaymentIntent
 * (transfer_group = bounty_<id>, automatic capture) and funds are transferred
 * to the hunter's Connect account on release — as opposed to the legacy
 * version-1 custodial-wallet ledger path (createEscrow/releaseEscrow via
 * lib/wallet-context.tsx), which is unchanged.
 *
 * Routing rule (enforced by callers): use these functions only for bounties
 * whose `payment_architecture_version === 2`. Version-1 bounties continue to
 * use the legacy wallet flow. Both coexist during the migration.
 *
 * Additive by design: nothing imports this yet. The funding/release/cancel
 * call sites are cut over to it as a separate, deliberate step.
 */

import { FINANCIAL_API_BASE_URL } from '../config/api';
import { supabase } from '../supabase';
import { logger } from '../utils/error-logger';

export interface CreateBountyPaymentResult {
  bountyPaymentId: string;
  paymentIntentId: string;
  /** Pass to Stripe's client SDK (PaymentSheet / confirmPayment) to charge the card. */
  clientSecret: string;
  status: string;
  amount: number;
  /** True when an existing PaymentIntent was returned instead of creating a new one. */
  reused?: boolean;
  /**
   * Which architecture the server actually routed this bounty to. 3 means a
   * manual-capture authorization, so a successful client confirmation lands on
   * 'requires_capture' rather than 'succeeded'. Absent means the legacy v2
   * automatic-capture path ran.
   */
  architectureVersion?: 2 | 3;
}

export interface ReleaseBountyPaymentResult {
  released: boolean;
  transferId: string;
  hunterId?: string;
  amount?: number;
  platformFee?: number;
  hunterAmount?: number;
  status: string;
  reused?: boolean;
}

export interface CancelBountyPaymentResult {
  canceled?: boolean;
  refunded?: boolean;
  refundId?: string | null;
  status: string;
  reused?: boolean;
}

export type BountyPaymentSettlement = 'released' | 'pending' | 'unknown';

/**
 * Raw bounty_payments.status per bounty (v2 only; participant RLS). Use it
 * when 'captured' (funded, not released) must be told apart from
 * 'release_pending' (transfer sent, not landed): the settlement summary above
 * calls both 'pending'.
 */
export async function getBountyPaymentStatuses(bountyIds: readonly string[]): Promise<Map<string, string>> {
  const statuses = new Map<string, string>();
  const ids = Array.from(new Set(bountyIds.map(String).filter(Boolean)));
  for (let offset = 0; offset < ids.length; offset += 100) {
    const { data, error } = await supabase
      .from('bounty_payments')
      .select('bounty_id, status')
      .in('bounty_id', ids.slice(offset, offset + 100));
    if (error) throw error;
    for (const payment of data ?? []) statuses.set(String(payment.bounty_id), String(payment.status ?? ''));
  }
  return statuses;
}

/** Payment confirmation for completed-job copy; lifecycle completion alone is not settlement. */
export async function getBountyPaymentSettlementStates(
  bountyIds: readonly string[]
): Promise<Map<string, BountyPaymentSettlement>> {
  const states = new Map<string, BountyPaymentSettlement>();
  const ids = Array.from(new Set(bountyIds.map(String).filter(Boolean)));
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    const { data, error } = await supabase
      .from('bounty_payments')
      .select('bounty_id, status, settlement_state')
      .in('bounty_id', batch);
    if (error) throw error;
    for (const payment of data ?? []) {
      const state: BountyPaymentSettlement =
        payment.status === 'released' && payment.settlement_state === 'stripe_settled'
          ? 'released'
          : payment.status === 'release_pending' || payment.settlement_state === 'stripe_pending'
            ? 'pending'
            : 'unknown';
      states.set(String(payment.bounty_id), state);
    }
  }
  return states;
}

const TERMINAL_CANCEL_STATUSES = new Set(['canceled', 'refunded']);

/**
 * Stripe has accepted the refund and it is on its way back to the card. Not
 * terminal (refund.failed can still revert it to captured), but the money is
 * no longer held for the bounty and /cancel will not refund it twice.
 */
export const REFUND_IN_FLIGHT_STATUS = 'refund_pending';

export interface CancelBountyPaymentOptions {
  /**
   * Treat `refund_pending` as done instead of throwing `cancel_pending`. For
   * a poster cancelling an open bounty: their refund was issued, and telling
   * them it failed (while blocking the delete forever) is false.
   */
  allowRefundPending?: boolean;
}

/**
 * Where a v2 bounty's money stands, read from the poster's own
 * bounty_payments row (RLS: bounty_payments_select_participant).
 *   held      – authorized or captured: cancelling must refund it
 *   returning – refund_pending or refunded: already on its way back
 *   none      – no row, never paid (pending_payment), voided (canceled)
 *   unknown   – the read failed; callers must not conclude nothing is held
 */
export type BountyPaymentHoldState = 'held' | 'returning' | 'none' | 'unknown';

export async function getBountyPaymentHoldState(bountyId: string): Promise<BountyPaymentHoldState> {
  try {
    const { data, error } = await supabase
      .from('bounty_payments')
      .select('status')
      .eq('bounty_id', bountyId)
      .maybeSingle();
    if (error) return 'unknown';
    const status = String((data as { status?: string } | null)?.status ?? '');
    if (status === 'authorized' || status === 'captured') return 'held';
    if (status === 'refund_pending' || status === 'refunded') return 'returning';
    // No row, pending_payment, canceled. `released` belongs to the hunter and
    // cannot exist on an open bounty, the only kind a poster can cancel.
    return 'none';
  } catch {
    return 'unknown';
  }
}

/** Error thrown when the edge function returns a non-2xx response. Carries the
 *  server's machine-readable `code` (e.g. 'hunter_not_onboarded') and message. */
export class BountyPaymentError extends Error {
  code?: string;
  httpStatus: number;
  constructor(message: string, httpStatus: number, code?: string) {
    super(message);
    this.name = 'BountyPaymentError';
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

async function getAccessToken(): Promise<string> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) {
    throw new BountyPaymentError('Not authenticated. Please sign in again.', 401, 'not_authenticated');
  }
  return token;
}

/**
 * How long one call may take. Release and cancel move money through Stripe,
 * so this is generous; without it a stalled connection spun forever.
 */
const REQUEST_TIMEOUT_MS = 30_000;

async function postBountyPayments<T>(path: string, body: Record<string, unknown>): Promise<T> {
  if (!FINANCIAL_API_BASE_URL) {
    throw new BountyPaymentError('Payments service is not configured.', 500, 'not_configured');
  }
  const token = await getAccessToken();

  let response: Response;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
  try {
    response = await fetch(`${FINANCIAL_API_BASE_URL}/bounty-payments${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: abort.signal,
    });
  } catch (networkErr) {
    if ((networkErr as { name?: string } | null)?.name === 'AbortError') {
      // The request may have been handled; the server's answer never came.
      logger.error?.('[bountyPayments] request timed out', { path });
      throw new BountyPaymentError(
        "We couldn't confirm this went through. Check the bounty before trying again.",
        0,
        'timeout'
      );
    }
    logger.error?.('[bountyPayments] network error', { path, networkErr });
    throw new BountyPaymentError('Network error. Please check your connection and try again.', 0, 'network_error');
  } finally {
    clearTimeout(timer);
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = (data && (data.error as string)) || `Request failed (${response.status}).`;
    throw new BountyPaymentError(message, response.status, data?.code);
  }
  return data as T;
}

/**
 * Fund a bounty (poster). Creates (or idempotently reuses) a PaymentIntent for
 * the bounty amount. The server first claims the bounty for card funding
 * (payment_architecture_version 2 or 3) and refuses, charging nothing, if the
 * poster's wallet has already paid for it.
 * The caller must confirm the returned `clientSecret` with Stripe's client SDK
 * (PaymentSheet / confirmPayment) to actually charge the poster's card.
 */
export async function createBountyPayment(bountyId: string): Promise<CreateBountyPaymentResult> {
  return postBountyPayments<CreateBountyPaymentResult>('/create', { bountyId });
}

/**
 * Release captured funds to the hunter (poster action on completion/approval).
 * `hunterId` is optional — the server falls back to the bounty's accepted_by.
 */
export async function releaseBountyPayment(
  bountyId: string,
  hunterId?: string
): Promise<ReleaseBountyPaymentResult> {
  return postBountyPayments<ReleaseBountyPaymentResult>('/release', {
    bountyId,
    ...(hunterId ? { hunterId } : {}),
  });
}

/**
 * Cancel a bounty payment (poster). Cancels the PaymentIntent before capture,
 * or issues a Stripe refund after capture. No-ops idempotently on terminal
 * states; rejects if funds were already released to the hunter.
 */
export async function cancelBountyPayment(
  bountyId: string,
  options: CancelBountyPaymentOptions = {}
): Promise<CancelBountyPaymentResult> {
  const result = await postBountyPayments<CancelBountyPaymentResult>('/cancel', { bountyId });
  const status = String(result?.status ?? '').toLowerCase();

  if (options.allowRefundPending && status === REFUND_IN_FLIGHT_STATUS) {
    return result;
  }
  if (!TERMINAL_CANCEL_STATUSES.has(status)) {
    throw new BountyPaymentError(
      `Bounty payment cancellation is still pending (${status || 'unknown'}).`,
      409,
      'cancel_pending'
    );
  }

  return result;
}

export const bountyPaymentsService = {
  createBountyPayment,
  releaseBountyPayment,
  cancelBountyPayment,
  getBountyPaymentHoldState,
};

export default bountyPaymentsService;
