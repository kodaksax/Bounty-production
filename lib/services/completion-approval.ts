import { analyticsService, type AnalyticsProperties, type PaymentFailedProperties } from './analytics-service';
import { logClientError, logClientInfo } from './monitoring';
import { isReleaseUnderReview } from './release-review';
import { failureEventProps } from '../utils/stripe-error';
import { createKeyedSingleFlight } from '../interaction/single-flight';

export interface ApproveAndReleaseOptions {
  bountyId: string | number;
  hunterId: string;
  title: string;
  isForHonor?: boolean;
  // Analytics only: the bounty's gross amount in dollars and the approving
  // poster's user id (the PostHog distinct id), carried on escrow_released.
  amount?: number;
  posterId?: string | null;
  // Analytics only: which settlement path released these funds, so v1/v2/v3
  // releases can be segmented. Omitted when the caller can't determine it.
  architecture?: 'v1' | 'v2' | 'v3';
  // releaseFn should return true on success
  releaseFn: (bountyId: string | number, hunterId: string, title: string) => Promise<boolean>;
  // approveFn should return true on success
  approveFn: (bountyId: string) => Promise<boolean>;
  // optional best-effort compensation when release fails after approve succeeds
  revertApproveFn?: (bountyId: string) => Promise<boolean>;
  // optional best-effort compensation when approve fails after release succeeds
  refundReleaseFn?: (
    bountyId: string | number,
    hunterId: string,
    title: string
  ) => Promise<boolean>;
  // optional notifyFn to inform hunter to rate poster
  notifyFn?: (userId: string, payload?: Record<string, any>) => Promise<void>;
}

// One approve-and-release per bounty at a time, whichever screen asks (the
// review modal and review-and-verify both call this). A second call made while
// one is running joins it rather than releasing again. The server is the
// backstop (Stripe idempotency keys and the already_released check in
// bounty-payments); this stops the duplicate request, and the misleading
// failure it would report, from being made at all.
const approveFlights = createKeyedSingleFlight();

/**
 * The payment was released, then recording the approval failed. Money has
 * moved, so callers must not say the payment failed or wasn't confirmed.
 * Approving again is safe: the release is idempotent server-side.
 */
export class ApprovalNotRecordedError extends Error {
  readonly released = true;

  constructor() {
    super(
      "The payment was released, but we couldn't mark the work approved. Refresh the job to check before trying again."
    );
    this.name = 'ApprovalNotRecordedError';
  }
}

export function approveAndRelease(opts: ApproveAndReleaseOptions): Promise<boolean> {
  return approveFlights.run(`approve:${String(opts.bountyId)}`, () => approveAndReleaseOnce(opts));
}

async function approveAndReleaseOnce(opts: ApproveAndReleaseOptions): Promise<boolean> {
  const {
    bountyId,
    hunterId,
    title,
    isForHonor,
    amount,
    posterId,
    architecture,
    releaseFn,
    approveFn,
    revertApproveFn,
    refundReleaseFn,
    notifyFn,
  } = opts;

  // Every production completion in the 30 days to 2026-09-28 came through
  // here (bounty_completed via=approve_submission), yet escrow_released only
  // fired from payout.tsx's Stripe-native branch and had never been seen.
  // payout_success is a different thing — a hunter's bank withdrawal of
  // their whole balance — and cannot carry a bounty_id.
  const releaseProps: AnalyticsProperties = {
    bounty_id: String(bountyId),
    bountyId: String(bountyId),
    ...(typeof amount === 'number' ? { amount } : {}),
    hunter_person_id: hunterId,
    poster_person_id: posterId || undefined,
    architecture,
    via: 'approve_submission',
  };

  // Guard against missing required identifiers
  if (!bountyId || !hunterId) {
    logClientError('approveAndRelease called with missing bountyId or hunterId', {
      bountyId,
      hunterId,
    });
    return false;
  }

  let released = false;

  try {
    // Never mark work approved before its paid settlement has succeeded.
    // A failed release must leave the submission pending for a safe retry.
    if (!isForHonor) {
      try {
        released = await releaseFn(bountyId, hunterId, title);
      } catch (releaseErr) {
        // Held for review is not a failed payment.
        if (isReleaseUnderReview(releaseErr)) throw releaseErr;
        trackRelease('payment_failed', {
          ...releaseProps,
          stage: 'release',
          ...failureEventProps(releaseErr, { flow: 'escrow_release' }),
        });
        throw releaseErr;
      }
      if (!released) {
        logClientError('Escrow release failed before completion approval', {
          bountyId,
          hunterId,
        });
        trackRelease('payment_failed', {
          ...releaseProps,
          stage: 'release',
          ...failureEventProps(undefined, {
            flow: 'escrow_release',
            fallbackCode: 'release_not_confirmed',
          }),
        });
        return false;
      }

      logClientInfo('Escrow released successfully during approveAndRelease', {
        bountyId,
        hunterId,
      });
      // releaseFn returning true is NOT the same as settlement being
      // confirmed for v3: useWallet().releaseFunds also returns true for
      // 'release_pending' once a transfer id exists, and only the Stripe
      // transfer.created webhook later marks it 'released'. Emit a distinct
      // pending event for v3 so escrow_released keeps meaning "settlement
      // confirmed" — matching payout.tsx's Stripe-native branch, which
      // deliberately waits for status === 'released' before emitting it.
      trackRelease(
        architecture === 'v3' ? 'escrow_release_pending' : 'escrow_released',
        releaseProps
      );
    }

    const approved = await approveFn(String(bountyId));
    if (!approved) {
      logClientError('approveFn failed after settlement', { bountyId, hunterId });
      return false;
    }

    // Notify hunter to rate the poster if notifyFn provided
    if (notifyFn) {
      try {
        await notifyFn(hunterId, { bountyId: String(bountyId), type: 'prompt_rate_poster' });
      } catch {
        // non-fatal
        logClientInfo('Failed to notify hunter to rate poster', { bountyId, hunterId });
      }
    }

    return true;
  } catch (err) {
    if (isReleaseUnderReview(err)) throw err;
    logClientError('approveAndRelease unexpected error', { error: err, bountyId, hunterId });
    // The release went through and only the approval failed: say that, in
    // our own words, rather than pass the approval's raw (database) error on
    // as if the payment had not happened.
    if (released) {
      throw new ApprovalNotRecordedError();
    }
    // Re-throw errors that carry a user-visible message (e.g. "no payout account",
    // "session expired") so the calling UI can display the specific reason rather than
    // the generic "contact support" fallback. Callers sanitize it for display.
    if (err instanceof Error && err.message) {
      throw err;
    }
    return false;
  }
}

// Fire-and-forget: analytics must never change whether approval succeeds.
// Overloaded like analyticsService.trackEvent: payment_failed needs `flow`.
function trackRelease(event: 'payment_failed', props: PaymentFailedProperties): void;
function trackRelease(event: 'escrow_released' | 'escrow_release_pending', props: AnalyticsProperties): void;
function trackRelease(
  event: 'escrow_released' | 'escrow_release_pending' | 'payment_failed',
  props: AnalyticsProperties
): void {
  try {
    const sent =
      event === 'payment_failed'
        ? analyticsService.trackEvent(event, props as PaymentFailedProperties)
        : analyticsService.trackEvent(event, props);
    void sent.catch(() => {});
  } catch {
    /* analytics is best-effort */
  }
}

export default approveAndRelease;
