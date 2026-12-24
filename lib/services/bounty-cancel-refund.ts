/**
 * Cancel an open, unhired bounty and give back anything held for it.
 *
 * This is the one path behind both the Inbox row's trash icon and the bounty
 * screen's "Cancel and refund" (SBA-10). It writes no refund logic of its own:
 * it calls the same endpoints the trash icon always has, which own the
 * owner-refund / acceptance race fix (#883, 20261013140000) — /wallet/refund
 * and /bounty-payments/cancel claim the bounty under the row lock the accept
 * RPCs take (fn_claim_owner_refund), so a refund and a hire can never both
 * win. Only after the refund settles is the bounty deleted.
 */
import type { BountyDeleteSource } from '../analytics/bounty-deleted';
import type { Bounty } from './database.types';
import { analyticsService } from './analytics-service';
import { withdrawableAfterProps } from './wallet-balance-split';
import { getBountyFundingRequirement } from './bounty-funding-service';
import { BountyPaymentError, bountyPaymentsService } from './bounty-payments-service';
import { bountyService } from './bounty-service';
import { isPhase2Bounty, isV3Bounty } from '../utils/payment-architecture';
import { failureEventProps } from '../utils/stripe-error';

/** Where the refund goes. Matches settlement-vocabulary's refunded copy. */
export type RefundDestination = 'wallet' | 'original_payment_method';

export interface CancelRefundPlan {
  /** Dollars going back to the poster. 0 when nothing is held. */
  refundAmount: number;
  /** Null when nothing is refunded. */
  destination: RefundDestination | null;
}

type CancellableBounty = Pick<Bounty, 'id' | 'title' | 'amount' | 'is_for_honor' | 'status'> &
  Partial<Pick<Bounty, 'accepted_by'>> &
  Record<string, unknown>;

export interface CancelRefundDeps {
  /** WalletContext.refundEscrow — resolves false (never throws) on failure. */
  refundEscrow: (bountyId: string | number, title: string, refundPercentage: number) => Promise<boolean>;
  /** Where the poster took it down from, for bounty_deleted. */
  source?: BountyDeleteSource;
}

/** The refund could not be completed, so the bounty was NOT deleted. */
export class BountyRefundFailedError extends Error {
  constructor(public readonly cause: unknown) {
    super('Could not refund escrowed funds. Please contact support before deleting.');
    this.name = 'BountyRefundFailedError';
  }
}

/** True while a poster may cancel the bounty themselves: open, nobody hired. */
export function canPosterCancelBounty(bounty: Pick<Bounty, 'status'> & { accepted_by?: unknown }): boolean {
  return bounty.status === 'open' && !bounty.accepted_by;
}

/**
 * What cancelling would give back. Asked of the SERVER rather than inferred
 * from funding_mode: an escrow can exist on an open at_accept bounty (e.g. one
 * created by an older build), and refusing to refund that would strand real
 * money.
 *
 * Stripe-native bounties (v2, the website's Checkout flow) hold their money in
 * bounty_payments, which getBountyFundingRequirement did not look at before
 * 20261021120000: it said "not funded" for every paid web bounty, so this
 * returned nothing-to-refund, the poster was told they hadn't been charged,
 * and the bounty was deleted with the charge still captured. So for those the
 * payment row itself is read first. Both fallbacks lean toward attempting the
 * refund: /bounty-payments/cancel is idempotent, and its "no payment" answer
 * is handled as nothing held.
 */
export async function planCancelRefund(bounty: CancellableBounty): Promise<CancelRefundPlan> {
  const paid = !bounty.is_for_honor && Number(bounty.amount) > 0 && bounty.status === 'open';
  if (!paid) return { refundAmount: 0, destination: null };
  const refund: CancelRefundPlan = { refundAmount: Number(bounty.amount), destination: 'original_payment_method' };

  if (isPhase2Bounty(bounty as any) || isV3Bounty(bounty as any)) {
    const hold = await bountyPaymentsService.getBountyPaymentHoldState(String(bounty.id));
    if (hold === 'held' || hold === 'returning') return refund;
    if (hold === 'none') return { refundAmount: 0, destination: null };
    // 'unknown': the read failed. Defer to the server's answer below.
  }

  const { alreadyFunded } = await getBountyFundingRequirement(bounty.id);
  if (!alreadyFunded) return { refundAmount: 0, destination: null };
  return isPhase2Bounty(bounty as any) || isV3Bounty(bounty as any)
    ? refund
    : { refundAmount: Number(bounty.amount), destination: 'wallet' };
}

function dollars(amount: number): string {
  return `$${amount % 1 === 0 ? amount.toFixed(0) : amount.toFixed(2)}`;
}

/** The in-app confirmation: what happens, how much comes back, and where. */
export function describeCancelRefund(
  bounty: Pick<Bounty, 'is_for_honor'>,
  plan: CancelRefundPlan
): { title: string; message: string; confirmLabel: string } {
  const lead = "It comes off the feed right away, and this can't be undone.";
  if (plan.destination && plan.refundAmount > 0) {
    const where = plan.destination === 'wallet' ? 'your Bounty balance' : 'your original payment method';
    return {
      title: 'Cancel and refund?',
      message: `${lead} ${dollars(plan.refundAmount)} goes back to ${where}.`,
      confirmLabel: 'Cancel and refund',
    };
  }
  return {
    title: 'Cancel this bounty?',
    message: bounty.is_for_honor
      ? `${lead} It's a for-honor bounty, so no money is involved.`
      : `${lead} You haven't been charged for it, so there's nothing to refund.`,
    confirmLabel: 'Cancel bounty',
  };
}

/** The line shown once the cancellation has gone through. */
export function describeCancelRefundDone(plan: CancelRefundPlan): string {
  if (plan.destination === 'wallet' && plan.refundAmount > 0) {
    return `It's off the feed, and ${dollars(plan.refundAmount)} is on its way back to your Bounty balance.`;
  }
  if (plan.destination === 'original_payment_method' && plan.refundAmount > 0) {
    // A card refund is issued at once but takes the bank days to post; saying
    // so stops "where's my money?" the next morning.
    return `It's off the feed, and ${dollars(plan.refundAmount)} is on its way back to your original payment method. Banks usually take 5–10 business days to show it.`;
  }
  return "It's off the feed.";
}

/**
 * Refund (when something is held), then delete. Throws
 * BountyRefundFailedError when the refund did not complete — the bounty is
 * left in place so no money is lost — and any other error if the delete
 * failed after a successful refund.
 */
export async function cancelAndRefundBounty(
  bounty: CancellableBounty,
  deps: CancelRefundDeps,
  plan?: CancelRefundPlan
): Promise<CancelRefundPlan> {
  let resolved = plan ?? (await planCancelRefund(bounty));

  if (resolved.destination) {
    const useV2 = isPhase2Bounty(bounty as any);
    const useV3 = isV3Bounty(bounty as any);
    const architecture = useV3 ? 'v3' : useV2 ? 'v2' : 'v1';
    try {
      await analyticsService.trackEvent('payment_architecture_routed', {
        bountyId: String(bounty.id),
        version: useV3 ? 3 : useV2 ? 2 : 1,
        context: 'cancel',
      });
    } catch {
      /* analytics is best-effort */
    }
    try {
      if (useV2 || useV3) {
        // Stripe-native escrow: cancels the PaymentIntent or v3 auth, or
        // refunds a captured charge. A refund Stripe has accepted
        // (refund_pending) counts: the money is on its way back, and treating
        // it as a failure told posters to contact support about a refund that
        // was working, and blocked the delete forever.
        let cancelStatus: string | null = null;
        try {
          const cancelResult = await bountyPaymentsService.cancelBountyPayment(String(bounty.id), {
            allowRefundPending: true,
          });
          cancelStatus = cancelResult.status;
        } catch (cancelErr) {
          // 404 no_payment: no bounty_payments row, so nothing is held.
          if (!(cancelErr instanceof BountyPaymentError && cancelErr.code === 'no_payment')) throw cancelErr;
        }
        if (cancelStatus === null) {
          resolved = { refundAmount: 0, destination: null };
        } else if (cancelStatus !== 'canceled' && cancelStatus !== 'refunded' && cancelStatus !== 'refund_pending') {
          throw new Error(`Escrow cancellation is still pending (${cancelStatus})`);
        } else if (cancelStatus === 'canceled') {
          // An authorization voided before capture: nothing was ever taken.
          resolved = { refundAmount: 0, destination: null };
        }
      } else {
        // refundEscrow signals failure by returning false, not by throwing —
        // so the boolean must be checked or a failed refund would still
        // delete the bounty and lose the money.
        const refunded = await deps.refundEscrow(bounty.id, bounty.title, 100); // 100% refund for unaccepted bounties
        if (!refunded) {
          throw new Error('Escrow refund did not complete');
        }
      }
      if (resolved.destination) {
        try {
          await analyticsService.trackEvent('escrow_refunded', {
            bountyId: String(bounty.id),
            architecture,
            amount: bounty.amount,
            ...(await withdrawableAfterProps()),
          });
        } catch {
          /* analytics is best-effort */
        }
      }
    } catch (refundError) {
      console.error('Error refunding escrow:', refundError);
      try {
        await analyticsService.trackEvent('payment_failed', {
          bountyId: String(bounty.id),
          architecture,
          stage: 'cancel',
          ...failureEventProps(refundError, { flow: 'cancel_refund' }),
        });
      } catch {
        /* analytics is best-effort */
      }
      throw new BountyRefundFailedError(refundError);
    }
  }

  const success = await bountyService.delete(bounty.id, deps.source);
  if (!success) {
    throw new Error('Failed to delete bounty');
  }
  return resolved;
}
