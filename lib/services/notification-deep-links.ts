import type { Notification, NotificationCategory, NotificationType } from '../types';
import { categoryForNotificationType } from '../config/notification-taxonomy';
import { isBundled } from '../config/notification-taxonomy';
import { bountyAppTabPath } from '../navigation/bounty-app-tab';
import { ROUTES } from '../routes';

/** Inbox → My Bounties, where a poster accepts or declines applications. */
export const POSTER_REQUESTS_PATH = bountyAppTabPath('messages', 'requests');

const WALLET_PATH = bountyAppTabPath('wallet');

/** The Home feed, where a hunter finds bounties to apply to. */
export const FIND_BOUNTIES_PATH = bountyAppTabPath('bounty');

/**
 * Where an operator's reminder (type 'admin_nudge', data.template) opens: the
 * screen where the person can do the thing it asks. The server names the
 * template, never the path, so a payload can't send anyone somewhere odd. An
 * unknown template (a newer server, an older app) opens the job.
 */
export function adminNudgePath(template: unknown, bountyId: string): string {
  switch (template) {
    case 'poster_unopened_offers':
      // "Who offered" for this job, where the poster chooses.
      return bountyAppTabPath('messages', 'requests', bountyId);
    case 'poster_no_offers':
      // The poster's job with the edit sheet open, like the quality nudge.
      return `/postings/${bountyId}?openEdit=true`;
    case 'poster_review_waiting':
      return `/postings/${bountyId}/review-and-verify`;
    case 'helper_silent':
      return `/in-progress/${bountyId}/hunter`;
    case 'cancel_request':
      return `/bounty/${bountyId}/cancellation-response`;
    default:
      return `/bounty/${bountyId}?source=notification`;
  }
}

/** Sent to the operator and nobody else, with or without the adminAlert flag. */
const OPERATOR_TYPES = new Set(['reconciliation_alert', 'reconciliation_digest', 'moderation_alert']);

function isOperatorAlert(ctx: { type: string; data?: Notification['data'] }): boolean {
  return ctx.data?.adminAlert === true || OPERATOR_TYPES.has(ctx.type);
}

/**
 * Where an operator's alert opens: the admin screen where that kind of thing is
 * handled. Read as a person's own notification, an alert that names a job
 * opened that job's dispute screen (there was no dispute), the money digest
 * opened the operator's own wallet, and an alert with no job did nothing.
 * Anything new opens Today, which lists whatever is waiting.
 */
export function operatorAlertPath(type: string, data: Record<string, unknown>): string {
  const id = (value: unknown) => (typeof value === 'string' && value ? value : null);
  const bountyId = id(data.bountyId) ?? id(data.bounty_id);
  const disputeId = id(data.disputeId);

  if (disputeId) return ROUTES.ADMIN.DISPUTE_DETAIL(disputeId);
  if (type === 'moderation_alert') {
    if (data.report_id) return ROUTES.ADMIN.REPORTS;
    return bountyId ? ROUTES.ADMIN.MODERATION_DETAIL(bountyId) : ROUTES.ADMIN.MODERATION;
  }
  if (type === 'reconciliation_digest' || data.finding_id) return ROUTES.ADMIN.BALANCE_RECONCILIATION;
  if (data.trust_review === true) return ROUTES.ADMIN.REVIEW_ACTIONS;
  if (data.ops_alert === true) {
    return String(data.alertKey ?? '').startsWith('release-held:')
      ? ROUTES.ADMIN.RELEASE_REVIEWS
      : ROUTES.ADMIN.COMMAND_CENTER;
  }
  return ROUTES.ADMIN.TODAY;
}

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
  if (isOperatorAlert(ctx)) return false;
  if (
    ctx.type === 'payout_setup_required' ||
    ctx.type === 'payout_setup_complete' ||
    ctx.type === 'release_waiting_on_hunter'
  ) {
    return false;
  }
  // Nothing to decide: tapping it opens the job, which says the offer closed.
  if (ctx.type === 'offer_not_chosen') {
    return false;
  }
  // A reminder opens the screen it is about; Accept / Decline would be wrong.
  if (ctx.type === 'admin_nudge' || ctx.type === 'hire_in_app_reminder') {
    return false;
  }
  // A support reply is read and answered in the support conversation itself.
  if (ctx.type === 'support_reply') {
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

  if (isOperatorAlert(ctx)) {
    return { kind: 'route', path: operatorAlertPath(ctx.type, data as Record<string, unknown>) };
  }

  switch (category) {
    case 'marketplace': {
      // An operator's reminder: the screen for the step it asks for.
      if (ctx.type === 'admin_nudge') {
        return bountyId ? { kind: 'route', path: adminNudgePath(data.template, bountyId) } : { kind: 'none' };
      }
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
      // "Ready to hire <helper>?" after a quiet job chat: the poster's job
      // page, where offers are accepted. The helper's chat when they have an
      // offer waiting (ask to be hired), else the job page with the offer
      // button.
      if (ctx.type === 'hire_in_app_reminder' && bountyId) {
        if (data.role === 'helper') {
          if (data.hasOffer === true && typeof data.conversationId === 'string') {
            return { kind: 'conversation', conversationId: data.conversationId };
          }
          return { kind: 'route', path: `/bounty/${bountyId}?source=notification` };
        }
        return { kind: 'route', path: `/postings/${bountyId}` };
      }
      // "The time you set for <job> has passed. Change the time or take it
      // down." (#1237): the poster's own job page, where both actions are.
      if (ctx.type === 'bounty_expiry' && bountyId) {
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
      // Hunter-facing "How was working with Sam?" (completion / rating_prompt,
      // sent an hour after approval by fn_remind_pending_hunter_ratings): the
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
      if (ctx.type === 'support_reply') {
        const ticketId = typeof data.ticketId === 'string' ? data.ticketId : null;
        return { kind: 'route', path: ticketId ? `/support/${ticketId}` : '/support' };
      }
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
      // Hunter, after finishing payout setup (#1238): the push carries the
      // waiting payments as data.bountyIds, not a bountyId. One payment opens
      // its payout screen; several open the wallet, which lists them all.
      if (ctx.type === 'payout_setup_complete') {
        const waiting = Array.isArray(data.bountyIds) ? data.bountyIds.filter((id) => id != null) : [];
        const only = waiting.length === 1 ? String(waiting[0]) : bountyId;
        return only
          ? { kind: 'route', path: `/in-progress/${only}/hunter/payout` }
          : { kind: 'route', path: WALLET_PATH };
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
