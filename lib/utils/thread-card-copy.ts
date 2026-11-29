/**
 * The words on one job-chat timeline card, by the viewer's side: the poster's
 * from poster-stage-copy.ts, the helper's from hunter-stage-copy.ts, and
 * anything both sides see from shared-job-copy.ts.
 */
import type { BountyThreadRole } from './bounty-thread-events';
import { hunterThreadCard, HUNTER_THREAD_COPY, hunterThreadPoster } from './hunter-stage-copy';
import { posterThreadCard, POSTER_THREAD_COPY } from './poster-stage-copy';
import { SHARED_THREAD_NOTE } from './shared-job-copy';
import type { ThreadCardCopy, ThreadCardInput } from './stage-copy-types';

export function threadCardCopy(role: BountyThreadRole, input: ThreadCardInput): ThreadCardCopy {
  return role === 'poster' ? posterThreadCard(input) : hunterThreadCard(input);
}

/** The centred note for a system event (cancelled, report closed, offer closed). */
export function threadSystemNote(kind: string): string {
  switch (kind) {
    case 'cancelled':
      return SHARED_THREAD_NOTE.cancelled;
    case 'dispute_resolved':
      return SHARED_THREAD_NOTE.disputeResolved;
    case 'application_declined':
      return SHARED_THREAD_NOTE.offerClosed;
    default:
      return SHARED_THREAD_NOTE.update;
  }
}

/** The eyebrow over the job card behind the other person's step. */
export function threadCardEyebrow(role: BountyThreadRole, otherName: string | null): string {
  return role === 'poster' ? POSTER_THREAD_COPY.cardEyebrow : HUNTER_THREAD_COPY.cardEyebrow(hunterThreadPoster(otherName).Name);
}

/** The note under the helper's live Hired card. */
export function threadHiredNote(role: BountyThreadRole, otherName: string | null): string | null {
  return role === 'hunter' ? HUNTER_THREAD_COPY.hiredNote(hunterThreadPoster(otherName).name) : null;
}
