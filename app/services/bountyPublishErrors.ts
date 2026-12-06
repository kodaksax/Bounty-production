/**
 * Publish outcomes that are not a plain "it didn't post".
 *
 * Kept apart from bountyService.ts so code that checks for them still works
 * where that service is replaced (screen tests mock it wholesale).
 */
import { getBountyPublishError } from 'lib/utils/bounty-publish-error';
import type { UserFriendlyError } from 'lib/utils/error-messages';

/**
 * The bounty was created, its payment step failed, and taking it back down
 * failed or could not be confirmed. It may still be live, and it may already
 * be paid for. Re-posting the same draft is refused while this is unresolved
 * (see bountyService.createBounty), so a retry cannot create a second one.
 */
export class BountyRollbackFailedError extends Error {
  readonly bountyId: string;

  constructor(bountyId: string | number) {
    super('Your bounty may still be posted. Open it to check before posting again.');
    this.name = 'BountyRollbackFailedError';
    this.bountyId = String(bountyId);
  }
}

/**
 * This draft was saved to post while offline and has not gone up yet.
 * Posting it again online would create it twice once the saved copy is sent.
 */
export class QueuedBountyPendingError extends Error {
  constructor() {
    super('This bounty is already waiting to post. It goes live as soon as your connection is back.');
    this.name = 'QueuedBountyPendingError';
  }
}

export function isBountyRollbackFailedError(error: unknown): error is BountyRollbackFailedError {
  return !!error && typeof error === 'object' && (error as { name?: unknown }).name === 'BountyRollbackFailedError';
}

/** What the composer shows for a failed publish. */
export function describePublishError(error: unknown): UserFriendlyError {
  if (isBountyRollbackFailedError(error)) {
    return {
      type: 'state_conflict',
      title: 'Check your bounty',
      message:
        "We couldn't finish posting this bounty, and it may still be live. Your payment may also have gone through. Open it to check before you post again.",
      action: 'View bounty',
      // Lets the banner show its action button; the action opens the bounty.
      retryable: true,
    };
  }
  if (error && typeof error === 'object' && (error as { name?: unknown }).name === 'QueuedBountyPendingError') {
    return {
      type: 'state_conflict',
      title: 'Already waiting to post',
      message: (error as Error).message,
      retryable: false,
    };
  }
  return getBountyPublishError(error);
}
