/**
 * Cards Bounty stops retrying for the rest of the app session.
 *
 * After Stripe declines a card with decline_code `fraudulent`, every retry
 * with that card is declined the same way, and each one adds to the card's
 * risk record. PostHog showed one payer retrying 7 times and another 3 times
 * (2026-12-02), and the payer who tried 7 times removed and re-added the
 * card in between, which gave it a new `pm_` id. So a card is matched by its
 * `pm_` id OR by brand + last4 + expiry (the server sends no fingerprint).
 *
 * The list lives in memory: it is cleared when the app restarts, and on
 * purpose not on sign-out.
 *
 * A stopped attempt still emits `payment_failed`, with the original
 * decline's properties plus `retry_blocked: true`. Existing payment_failed
 * insights keep counting it; filter on retry_blocked to tell the two apart.
 */
import type { FailureEventProps, PaymentFlow } from '../utils/stripe-error';
import { analyticsService } from './analytics-service';

/** Decline codes that block the card for the session. */
const BLOCKING_DECLINE_CODES = new Set(['fraudulent']);

/** What the payer sees after the decline and on every stopped retry. */
export const BLOCKED_CARD_MESSAGE = "This card can't be used on Bounty. Try a different card.";

export interface BlockablePaymentMethod {
  id: string;
  card?: {
    brand?: string;
    last4?: string;
    exp_month?: number;
    exp_year?: number;
  } | null;
}

interface BlockedEntry {
  id: string;
  signature: string | null;
  failure: FailureEventProps;
}

const blocked: BlockedEntry[] = [];

/** brand+last4+expiry, or null when any part is missing or masked. */
function cardSignature(pm: BlockablePaymentMethod): string | null {
  const c = pm.card;
  if (!c?.brand || !c.last4 || !/^\d{4}$/.test(c.last4) || !c.exp_month || !c.exp_year) {
    return null;
  }
  return `${c.brand.toLowerCase()}:${c.last4}:${c.exp_month}/${c.exp_year}`;
}

/** True when this failure should block the card for the session. */
export function isBlockingDecline(
  failure: { decline_code?: string | null } | null | undefined
): boolean {
  return !!failure?.decline_code && BLOCKING_DECLINE_CODES.has(failure.decline_code);
}

/** Records the card so later attempts with it are stopped before Stripe. */
export function blockPaymentMethod(pm: BlockablePaymentMethod, failure: FailureEventProps): void {
  if (!pm.id || findBlockedPaymentMethod(pm)) return;
  blocked.push({ id: pm.id, signature: cardSignature(pm), failure });
}

/** The block entry for this card, or null when it may be charged. */
export function findBlockedPaymentMethod(pm: BlockablePaymentMethod): BlockedEntry | null {
  const signature = cardSignature(pm);
  return (
    blocked.find(
      entry => entry.id === pm.id || (signature !== null && entry.signature === signature)
    ) ?? null
  );
}

/**
 * Emits payment_failed for a stopped retry and returns the failure to hand
 * back to the caller: the original decline, marked retry_blocked.
 *
 * `flow` is the flow of the attempt being stopped, which can differ from the
 * one the card was first declined in (declined on a top-up, then tried again
 * to publish a bounty), so it replaces the original decline's flow.
 */
export async function trackRetryBlocked(
  entry: BlockedEntry,
  context: { stage: 'initiate' | 'confirm'; amount?: number; paymentMethodId: string; flow: PaymentFlow }
): Promise<FailureEventProps> {
  // The stopped attempt never reached Stripe: it has no intent, charge or
  // request of its own, so the original decline's ids would mislead.
  const {
    payment_intent_id: _pi,
    charge_id: _charge,
    request_id: _request,
    ...decline
  } = entry.failure;
  const failure: FailureEventProps = { ...decline, flow: context.flow, retry_blocked: true };
  try {
    await analyticsService.trackEvent('payment_failed', {
      ...(context.amount !== undefined ? { amount: context.amount, currency: 'usd' } : {}),
      paymentMethodId: context.paymentMethodId,
      ...failure,
      stage: context.stage,
    });
  } catch {
    /* analytics is best-effort */
  }
  return failure;
}

/** Test hook. */
export function clearBlockedPaymentMethods(): void {
  blocked.length = 0;
}
