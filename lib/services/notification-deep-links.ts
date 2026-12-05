import type { Notification, NotificationCategory, NotificationType } from '../types';
import { categoryForNotificationType } from '../config/notification-taxonomy';
import { isBundled } from '../config/notification-taxonomy';
import { bountyAppTabPath } from '../navigation/bounty-app-tab';

/** Inbox → My Bounties, where a poster accepts or declines applications. */
export const POSTER_REQUESTS_PATH = bountyAppTabPath('messages', 'requests');

const WALLET_PATH = bountyAppTabPath('wallet');

/** The Home feed, where a hunter finds bounties to apply to. */
export const FIND_BOUNTIES_PATH = bountyAppTabPath('bounty');

/**
 * Single source of truth for "where does tapping this notification go" and
 * "does tapping it open the rich-action sheet instead of navigating away".
 * Replaces the ad-hoc if/else chains that used to live independently in
 * lib/context/notification-context.tsx (handleNotificationTap) and
 * components/notifications-bell.tsx (handleNotificationPress).
 */

export type DeepLinkAction =
  | { kind: 'route'; path: string }
  | { kind: 'conversation'; conversationId: string }
  | { kind: 'none' };

export interface NotificationDeepLinkContext {
  type: NotificationType | string;
  category?: NotificationCategory;
  data?: Notification['data'];
}

export function getNotificationBountyId(data?: Notification['data']): string | null {
  if (!data) return null;
  const bountyId = data.bountyId ?? data.bounty_id;
  return bountyId == null ? null : String(bountyId);
}

/**
 * Categories/types whose single (non-bundled) form supports a multi-action
 * rich sheet (Accept/Decline/Reply/Withdraw). Bundled notifications and every
 * other category fall back to plain navigation via resolveNotificationDeepLink.
 */
export function supportsActionSheet(ctx: NotificationDeepLinkContext, notification?: Pick<Notification, 'count'>): boolean {
  if (notification && isBundled(notification)) {
    // Bundled marketplace/messages notifications can't disambiguate which
    // applicant/conversation to act on — fall back to plain navigation.
    return false;
  }
  if (ctx.type === 'payout_setup_required' || ctx.type === 'release_waiting_on_hunter') {
    return false;
  }
  // Nothing to decide: tapping it opens the job, which says the offer closed.
  if (ctx.type === 'offer_not_chosen') {
    return false;
  }
  // A call has no Reply / Accept sheet: tapping it opens the job chat.
  if (ctx.type === 'call_missed' || ctx.type === 'call_incoming') {
    return false;
  }
  const category = ctx.category ?? categoryForNotificationType(ctx.type);
  return category === 'marketplace' || category === 'messages' || category === 'payments';
}

export function resolveNotificationDeepLink(ctx: NotificationDeepLinkContext): DeepLinkAction {
  const category = ctx.category ?? categoryForNotificationType(ctx.type);
  const data = ctx.data ?? {};
  // Accept both nearby-bounty payload keys.
  const bountyId = getNotificationBountyId(data);

  // A call (missed, or ringing now) opens the job chat with that person,
  // where "Call back" is. data.role is the recipient's side of the job.
  if ((ctx.type === 'call_missed' || ctx.type === 'call_incoming') && bountyId) {
    const raw = data as Record<string, unknown>;
    const role = raw.role === 'poster' ? 'poster' : 'hunter';
    const other = typeof raw.otherUserId === 'string' ? raw.otherUserId : null;
    const withParam = role === 'poster' && other ? `&with=${encodeURIComponent(other)}` : '';
    return { kind: 'route', path: `/tabs/bounty-thread/${bountyId}?role=${role}${withParam}` };
  }

  switch (category) {
    case 'marketplace': {
      // Poster-facing quality nudges go to the poster's own bounty management
      // screen with the edit modal pre-opened, not the public bounty view —
      // the CTA is "Add details", not "View bounty".
      if (ctx.type === 'bounty_quality_nudge' && bountyId) {
        return { kind: 'route', path: `/postings/${bountyId}?openEdit=true` };
      }
      // Poster-facing "add a location" nudge (BNTY-02): an in-person bounty
      // with no geom can never be matched, so the CTA is to edit the Where
      // section. Same landing as the quality nudge -- the edit modal.
      if (ctx.type === 'bounty_location_nudge' && bountyId) {
        return { kind: 'route', path: `/postings/${bountyId}?openEdit=true` };
      }
      // Poster-facing pending-application nudge: go straight to the
      // applicant management screen (where Accept/Decline live), not the
      // public bounty view -- same reasoning as the quality nudge above.
      if (ctx.type === 'application_pending_reminder' && bountyId) {
        return { kind: 'route', path: `/postings/${bountyId}` };
      }
      // Poster-facing "you never rated your hunter" nudge: the poster's own
      // bounty screen with ?openReview=true, which opens PosterReviewModal on
      // its rating step (unless this hunter was already rated for this job).
      // Its "Leave a review" button used to push the payout receipt, which has
      // no rating UI.
      if (ctx.type === 'rating_reminder' && bountyId) {
        return { kind: 'route', path: `/postings/${bountyId}?openReview=true` };
      }
      // Hunter-facing "Please rate the poster" (completion / rating_prompt,
      // enqueued on approval by handle_completion_review_notification): the
      // hunter's payout screen carries the rate-the-poster card. It used to
      // fall through to the public bounty view, which has no rating UI.
      if (ctx.type === 'completion' && data.subtype === 'rating_prompt' && bountyId) {
        return { kind: 'route', path: `/in-progress/${bountyId}/hunter/payout` };
      }
      // A new application is only ever sent to the poster, and the only thing
      // to do with it is accept/decline -- land on the Requests tab where that
      // happens (GitHub #809), even for bundled notifications with no bountyId.
      // With a bountyId, My Jobs opens "Who offered" for that job.
      if (ctx.type === 'application') {
        return { kind: 'route', path: bountyId ? bountyAppTabPath('messages', 'requests', bountyId) : POSTER_REQUESTS_PATH };
      }
      // The unfinished-post reminder: the Post tab, where the composer offers
      // to continue the draft from the step it stopped on.
      if (ctx.type === 'draft_reminder') {
        return { kind: 'route', path: bountyAppTabPath('postings') };
      }
      // Hunter's daily closure digest (SBA-09): bountyId is the first live
      // alternative it names. With none, the next step is still finding
      // another bounty, so go to the feed rather than nowhere.
      if (ctx.type === 'application_closure_digest') {
        return bountyId
          ? { kind: 'route', path: `/bounty/${bountyId}?source=notification` }
          : { kind: 'route', path: FIND_BOUNTIES_PATH };
      }
      if (bountyId) return { kind: 'route', path: `/bounty/${bountyId}?source=notification` };
      return { kind: 'none' };
    }
    case 'messages': {
      if (data.conversationId) return { kind: 'conversation', conversationId: data.conversationId };
      return { kind: 'none' };
    }
    case 'payments': {
      if (ctx.type === 'payout_method_changed' || ctx.type === 'bank_disconnected') {
        return { kind: 'route', path: WALLET_PATH };
      }
      // The only thing a hunter can do about it is finish Connect onboarding.
      if (ctx.type === 'payout_setup_required') {
        return { kind: 'route', path: '/wallet/connect/embedded-onboarding' };
      }
      // Poster: back to their own bounty, where the payout state is shown.
      if (ctx.type === 'release_waiting_on_hunter' && bountyId) {
        return { kind: 'route', path: `/postings/${bountyId}` };
      }
      if (bountyId) return { kind: 'route', path: `/bounty/${bountyId}?source=notification` };
      return { kind: 'route', path: WALLET_PATH };
    }
    case 'security': {
      if (bountyId) return { kind: 'route', path: `/bounty/${bountyId}/dispute` };
      return { kind: 'none' };
    }
    case 'verification': {
      if (ctx.type === 'verification_verified') return { kind: 'route', path: '/verification/verified' };
      if (ctx.type === 'verification_rejected') return { kind: 'route', path: '/verification/rejected' };
      return { kind: 'route', path: '/verification/pending' };
    }
    case 'followers': {
      if (data.followerId) return { kind: 'route', path: `/profile/${data.followerId}` };
      return { kind: 'none' };
    }
    case 'marketing': {
      if (data.deepLinkPath) return { kind: 'route', path: data.deepLinkPath };
      return { kind: 'route', path: '/notifications' };
    }
    default:
      return { kind: 'none' };
  }
}
