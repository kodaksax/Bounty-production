import type { Notification, NotificationCategory, NotificationType } from '../types';

/**
 * Notification category taxonomy — single client-side source of truth for
 * type -> category mapping and quiet-hours urgency rules.
 *
 * Mirrored by hand in supabase/functions/process-notification/index.ts
 * (TYPE_CATEGORY / URGENT_TYPES) since Deno's edge function bundler doesn't
 * support importing from lib/. Keep both in sync when adding a new type.
 */
export const NOTIFICATION_TYPE_CATEGORY: Record<NotificationType, NotificationCategory> = {
  application: 'marketplace',
  acceptance: 'marketplace',
  completion: 'marketplace',
  cancellation_request: 'marketplace',
  cancellation_accepted: 'marketplace',
  cancellation_rejected: 'marketplace',
  stale_bounty: 'marketplace',
  stale_bounty_cancelled: 'marketplace',
  stale_bounty_reposted: 'marketplace',
  update: 'marketplace',
  bounty_nearby: 'marketplace',
  bounty_expiry: 'marketplace',
  // "<poster> posted a job like last time" (#1317, invite_past_helper).
  rehire_invite: 'marketplace',
  // "Ready to hire <helper>?" after a job chat goes quiet (fn_remind_hire_in_app).
  hire_in_app_reminder: 'marketplace',
  review_needed: 'marketplace',
  bounty_quality_nudge: 'marketplace',
  bounty_location_nudge: 'marketplace',
  application_pending_reminder: 'marketplace',
  application_expired: 'marketplace',
  application_bounty_closed: 'marketplace',
  application_closure_digest: 'marketplace',
  offer_not_chosen: 'marketplace',
  // An operator's reminder about the person's own job (admin_send_nudge).
  // Obeys their marketplace switches and quiet hours, like the app's reminders.
  admin_nudge: 'marketplace',
  rating_reminder: 'marketplace',
  draft_reminder: 'marketplace',

  message: 'messages',
  // Mirrors process-notification: a reply in the app's support chat.
  support_reply: 'messages',

  payment: 'payments',
  payout_paid: 'payments',
  payout_failed: 'payments',
  payout_canceled: 'payments',
  withdrawal_reversed: 'payments',
  bank_disconnected: 'payments',
  payout_method_changed: 'payments',
  payout_setup_required: 'payments',
  // Push-only for now (webhooks, v3 onboarding re-check). process-notification
  // still files it under marketplace: see #1238.
  payout_setup_complete: 'payments',
  release_waiting_on_hunter: 'payments',
  balance_update: 'payments',

  dispute_created: 'security',
  dispute_resolved: 'security',
  workflow_dispute_created: 'security',
  dispute_escalated: 'security',
  account_warning: 'security',
  account_restricted: 'security',
  // Phase 4 operator page. 'security' so push/in-app cannot be disabled and
  // quiet hours are bypassed — mirrors process-notification's TYPE_CATEGORY.
  reconciliation_alert: 'security',
  // Scam/abuse flag for admins; same forced, quiet-hours-exempt delivery.
  moderation_alert: 'security',
  // Phase 4 daily digest. 'payments' (non-security) so delivery is not forced
  // and quiet hours apply — this is informational, not a page.
  reconciliation_digest: 'payments',

  verification_submitted: 'verification',
  verification_verified: 'verification',
  verification_rejected: 'verification',
  verification_canceled: 'verification',

  follow: 'followers',

  marketing_promo: 'marketing',
  proof_consent_request: 'marketing',
};

export const NOTIFICATION_CATEGORIES: NotificationCategory[] = [
  'marketplace', 'messages', 'payments', 'security', 'verification', 'followers', 'marketing',
];

export const NOTIFICATION_CATEGORY_LABELS: Record<NotificationCategory, string> = {
  marketplace: 'Marketplace',
  messages: 'Messages',
  payments: 'Payments',
  security: 'Security',
  verification: 'Verification',
  followers: 'Followers',
  marketing: 'Marketing',
};

export function categoryForNotificationType(type: NotificationType | string): NotificationCategory {
  return (NOTIFICATION_TYPE_CATEGORY as Record<string, NotificationCategory>)[type] ?? 'marketplace';
}

/**
 * Types that bypass quiet hours. Every `security`-category type is always
 * urgent even if not individually listed here (see isUrgentNotification).
 */
const URGENT_TYPES = new Set<NotificationType>([
  'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'dispute_escalated',
  'account_warning', 'account_restricted',
  'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected',
  'verification_rejected',
]);

export function isUrgentNotification(type: NotificationType | string): boolean {
  return categoryForNotificationType(type) === 'security' || URGENT_TYPES.has(type as NotificationType);
}

/** Categories where push + in-app delivery cannot be disabled by the user. */
export function isForcedChannel(category: NotificationCategory, channel: 'push' | 'email' | 'in_app' | 'sms'): boolean {
  return (category === 'security' || category === 'verification') && (channel === 'push' || channel === 'in_app');
}

/** Whether a bundled notification (count > 1) still supports its category's rich actions. */
export function isBundled(notification: Pick<Notification, 'count'>): boolean {
  return (notification.count ?? 1) > 1;
}
