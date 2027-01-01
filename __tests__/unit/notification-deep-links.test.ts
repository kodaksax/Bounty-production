/**
 * Deep-link resolution for the bounty_quality_nudge notification type, added
 * alongside the bounty-quality-score/poster-nudge migration. A poster nudge
 * ("add details", "get better applications") should never send the poster to
 * the generic public bounty view -- it needs to land them on their own
 * bounty-management screen with the edit modal already open.
 *
 * Also covers a plain bounty_nearby case as a regression guard: the
 * bounty_quality_nudge branch was added as a special case ahead of the
 * general marketplace bountyId routing, so it must not shadow it.
 */
import { FIND_BOUNTIES_PATH, resolveNotificationDeepLink, supportsActionSheet } from '../../lib/services/notification-deep-links';
import { categoryForNotificationType } from '../../lib/config/notification-taxonomy';

describe('resolveNotificationDeepLink: bounty_quality_nudge', () => {
  test('routes to the poster bounty-management screen with the edit modal pre-opened', () => {
    const action = resolveNotificationDeepLink({
      type: 'bounty_quality_nudge',
      data: { bountyId: 'abc-123' },
    });
    expect(action).toEqual({ kind: 'route', path: '/postings/abc-123?openEdit=true' });
  });

  test('never falls through to the public bounty view, even though category is marketplace', () => {
    const action = resolveNotificationDeepLink({
      type: 'bounty_quality_nudge',
      data: { bountyId: 'abc-123' },
    });
    expect(action.kind === 'route' && action.path).not.toMatch(/^\/bounty\//);
  });

  test('resolves to none when the payload is missing bountyId', () => {
    const action = resolveNotificationDeepLink({ type: 'bounty_quality_nudge', data: {} });
    expect(action).toEqual({ kind: 'none' });
  });

  test('supports the rich action sheet like other marketplace notifications', () => {
    expect(supportsActionSheet({ type: 'bounty_quality_nudge', data: { bountyId: 'abc-123' } })).toBe(true);
  });
});

describe('resolveNotificationDeepLink: application', () => {
  test('routes a new application to the poster Requests tab where Accept/Decline live', () => {
    const action = resolveNotificationDeepLink({
      type: 'application',
      data: { bountyId: 'abc-123' },
    });
    // Names the job, so My Jobs opens "Who offered" for that job, not another.
    expect(action).toEqual({ kind: 'route', path: '/tabs/bounty-app?tab=messages&initialTab=requests&bountyId=abc-123' });
  });

  test('routes the pending-application reminder to the same screen', () => {
    const action = resolveNotificationDeepLink({
      type: 'application_pending_reminder',
      data: { bountyId: 'abc-123' },
    });
    expect(action).toEqual({ kind: 'route', path: '/postings/abc-123' });
  });

  // #1317: "<poster> posted a job like last time" goes to the job itself,
  // where the helper can offer in one tap.
  test('routes a rehire invite to the public job page', () => {
    const action = resolveNotificationDeepLink({ type: 'rehire_invite', data: { bounty_id: 'abc-123' } });
    expect(action).toEqual({ kind: 'route', path: '/bounty/abc-123?source=notification' });
  });

  // #1237: "The time you set … has passed. Change the time or take it down."
  test('routes the time-passed notice to the poster job page, not the public view', () => {
    const action = resolveNotificationDeepLink({ type: 'bounty_expiry', data: { bounty_id: 'abc-123' } });
    expect(action).toEqual({ kind: 'route', path: '/postings/abc-123' });
  });

  test('never falls through to the public bounty view, even though category is marketplace', () => {
    const action = resolveNotificationDeepLink({
      type: 'application',
      data: { bountyId: 'abc-123' },
    });
    expect(action.kind === 'route' && action.path).not.toMatch(/^\/bounty\//);
  });

  test('still routes when the payload is missing bountyId', () => {
    const action = resolveNotificationDeepLink({ type: 'application', data: {} });
    expect(action).toEqual({ kind: 'route', path: '/tabs/bounty-app?tab=messages&initialTab=requests' });
  });
});

describe('application_pending_reminder: per-bounty digest payload (SBA-04)', () => {
  // What fn_remind_posters_of_pending_requests queues since 20261019120000:
  // the old keys (bountyId/requestId/hunterId/stage) plus scope,
  // applicantCount and bountyTitle; the outbox `count` becomes the in-app
  // row's count.
  const digestData = {
    type: 'application_pending_reminder',
    scope: 'bounty',
    bountyId: 'abc-123',
    bountyTitle: 'Walk my dog',
    applicantCount: 3,
    stage: 1,
    requestId: 'req-oldest',
    hunterId: 'hunter-oldest',
  };

  test('routes the digest to the poster bounty-management screen', () => {
    const action = resolveNotificationDeepLink({ type: 'application_pending_reminder', data: digestData });
    expect(action).toEqual({ kind: 'route', path: '/postings/abc-123' });
  });

  test('routes a snake_case bounty_id payload the same way', () => {
    const action = resolveNotificationDeepLink({ type: 'application_pending_reminder', data: { bounty_id: 'abc-123' } });
    expect(action).toEqual({ kind: 'route', path: '/postings/abc-123' });
  });

  test('a digest covering several applicants navigates instead of offering Accept/Decline for one of them', () => {
    expect(supportsActionSheet({ type: 'application_pending_reminder', data: digestData }, { count: 3 })).toBe(false);
  });

  test('a single-applicant digest keeps the one-tap action sheet, as old reminders did', () => {
    expect(
      supportsActionSheet({ type: 'application_pending_reminder', data: { ...digestData, applicantCount: 1 } }, { count: 1 })
    ).toBe(true);
  });

  test('legacy per-application reminders already in flight still route and keep the action sheet', () => {
    const legacy = { type: 'application_pending_reminder', bountyId: 'abc-123', requestId: 'req-1', hunterId: 'h-1', stage: 2 };
    expect(resolveNotificationDeepLink({ type: 'application_pending_reminder', data: legacy })).toEqual({
      kind: 'route',
      path: '/postings/abc-123',
    });
    expect(supportsActionSheet({ type: 'application_pending_reminder', data: legacy }, { count: 1 })).toBe(true);
  });
});

describe('resolveNotificationDeepLink: bounty_nearby (regression guard)', () => {
  test('still routes to the public bounty view with the notification-source tag', () => {
    const action = resolveNotificationDeepLink({
      type: 'bounty_nearby',
      data: { bountyId: 'xyz-789' },
    });
    expect(action).toEqual({ kind: 'route', path: '/bounty/xyz-789?source=notification' });
  });

  // The two older nearby-bounty triggers write the id as snake_case
  // `bounty_id`. Before the resolver accepted both keys, these taps fell
  // through to { kind: 'none' } and opened nothing.
  test('routes when the trigger payload uses the snake_case bounty_id key', () => {
    const action = resolveNotificationDeepLink({
      type: 'bounty_nearby',
      data: { bounty_id: 'xyz-789' },
    });
    expect(action).toEqual({ kind: 'route', path: '/bounty/xyz-789?source=notification' });
  });

  test('prefers camelCase bountyId when both keys are present', () => {
    const action = resolveNotificationDeepLink({
      type: 'bounty_nearby',
      data: { bountyId: 'camel-1', bounty_id: 'snake-2' },
    });
    expect(action).toEqual({ kind: 'route', path: '/bounty/camel-1?source=notification' });
  });
});

describe('resolveNotificationDeepLink: application (GitHub #809)', () => {
  test('sends the poster to the Requests tab where applications are accepted or declined', () => {
    const action = resolveNotificationDeepLink({
      type: 'application',
      data: { bountyId: 'abc-123', hunterId: 'h-1' },
    });
    expect(action).toEqual({
      kind: 'route',
      path: '/tabs/bounty-app?tab=messages&initialTab=requests&bountyId=abc-123',
    });
  });

  test('still routes a bundled application notification that carries no bountyId', () => {
    const action = resolveNotificationDeepLink({ type: 'application', data: {} });
    expect(action.kind).toBe('route');
  });

  test('never resolves to a /bounty/:id URL (which the admin console used to shadow)', () => {
    const action = resolveNotificationDeepLink({ type: 'application', data: { bountyId: 'abc-123' } });
    expect(action.kind === 'route' && action.path).not.toMatch(/^\/bounty\//);
  });
});

describe('resolveNotificationDeepLink: bounty_location_nudge', () => {
  // BNTY-02: an in-person bounty with no location can never be matched, so the
  // liquidity sweep nudges the poster once. It must land on the poster's own
  // bounty-management screen with the edit modal open (where the Where field
  // lives), exactly like the quality nudge -- never the public bounty view.
  test('routes to the poster bounty-management screen with the edit modal pre-opened', () => {
    const action = resolveNotificationDeepLink({
      type: 'bounty_location_nudge',
      data: { bountyId: 'abc-123', section: 'where' },
    });
    expect(action).toEqual({ kind: 'route', path: '/postings/abc-123?openEdit=true' });
  });

  test('resolves to none when the payload is missing bountyId', () => {
    const action = resolveNotificationDeepLink({ type: 'bounty_location_nudge', data: {} });
    expect(action).toEqual({ kind: 'none' });
  });

  test('supports the rich action sheet like other marketplace notifications', () => {
    expect(supportsActionSheet({ type: 'bounty_location_nudge', data: { bountyId: 'abc-123' } })).toBe(true);
  });
});

/**
 * Hunter -> poster rating (rating integrity 2026-10-02). The "Please rate the
 * poster" push (type completion, subtype rating_prompt) was sent 42 times on
 * prod and produced 0 ratings: it opened the public bounty view, which has no
 * rating UI. It must land on the hunter's payout screen, which does.
 */
describe('resolveNotificationDeepLink: completion / rating_prompt', () => {
  test('routes the hunter to their payout screen, where the rate-the-poster card lives', () => {
    const action = resolveNotificationDeepLink({
      type: 'completion',
      data: { subtype: 'rating_prompt', bounty_id: 'b-1', bountyId: 'b-1' },
    });
    expect(action).toEqual({ kind: 'route', path: '/in-progress/b-1/hunter/payout' });
  });

  test('other completion notifications keep the default bounty route', () => {
    const action = resolveNotificationDeepLink({
      type: 'completion',
      data: { subtype: 'approval', bountyId: 'b-1' },
    });
    expect(action).toEqual({ kind: 'route', path: '/bounty/b-1?source=notification' });
  });

  test('rating_prompt without a bounty id resolves to none', () => {
    expect(resolveNotificationDeepLink({ type: 'completion', data: { subtype: 'rating_prompt' } })).toEqual({ kind: 'none' });
  });
});

describe('payment notifications with direct destinations', () => {
  test('opens payout setup and release-waiting destinations without the action sheet', () => {
    expect(supportsActionSheet({ type: 'payout_setup_required', category: 'payments' })).toBe(false);
    expect(supportsActionSheet({ type: 'release_waiting_on_hunter', category: 'payments' })).toBe(false);
  });

  test('resolves both notifications to their intended destinations', () => {
    expect(resolveNotificationDeepLink({ type: 'payout_setup_required', category: 'payments' })).toEqual({
      kind: 'route',
      path: '/wallet/connect/embedded-onboarding',
    });
    expect(resolveNotificationDeepLink({
      type: 'release_waiting_on_hunter',
      category: 'payments',
      data: { bountyId: 'abc-123' },
    })).toEqual({ kind: 'route', path: '/postings/abc-123' });
  });
});

describe('application_closure_digest (SBA-09)', () => {
  test('opens the first live alternative it names', () => {
    expect(resolveNotificationDeepLink({
      type: 'application_closure_digest',
      data: { bountyId: 'alt-1', closedCount: 3, items: [], alternatives: [{ bountyId: 'alt-1' }] },
    })).toEqual({ kind: 'route', path: '/bounty/alt-1?source=notification' });
  });

  test('with no alternative, goes to the feed instead of nowhere', () => {
    expect(resolveNotificationDeepLink({
      type: 'application_closure_digest',
      data: { closedCount: 1, items: [], alternatives: [] },
    })).toEqual({ kind: 'route', path: FIND_BOUNTIES_PATH });
    expect(FIND_BOUNTIES_PATH).toContain('tab=bounty');
  });

  test('is a marketplace notification that opens the sheet (full text + one button)', () => {
    expect(categoryForNotificationType('application_closure_digest')).toBe('marketplace');
    expect(supportsActionSheet({ type: 'application_closure_digest' }, { count: 1 })).toBe(true);
  });

  test('held per-closure rows still open their bounty', () => {
    expect(resolveNotificationDeepLink({
      type: 'application_expired',
      data: { bountyId: 'b1', applicationId: 'r1', heldForDigest: true },
    })).toEqual({ kind: 'route', path: '/bounty/b1?source=notification' });
  });
});

// #1238: the v3 "Payout setup complete" push carries data.bountyIds (an
// array), not a bountyId, and its type was unknown here, so a tap went nowhere.
describe('resolveNotificationDeepLink: payout_setup_complete', () => {
  test('is a payments notice', () => {
    expect(categoryForNotificationType('payout_setup_complete')).toBe('payments');
  });

  test('one waiting payment opens its payout screen', () => {
    expect(
      resolveNotificationDeepLink({ type: 'payout_setup_complete', data: { bountyIds: ['b1'], skipInApp: true } })
    ).toEqual({ kind: 'route', path: '/in-progress/b1/hunter/payout' });
  });

  test('several waiting payments open the wallet', () => {
    expect(
      resolveNotificationDeepLink({ type: 'payout_setup_complete', data: { bountyIds: ['b1', 'b2'] } })
    ).toEqual({ kind: 'route', path: '/tabs/bounty-app?tab=wallet' });
  });

  test('no list still goes somewhere: the wallet', () => {
    expect(resolveNotificationDeepLink({ type: 'payout_setup_complete', data: {} })).toEqual({
      kind: 'route',
      path: '/tabs/bounty-app?tab=wallet',
    });
  });

  test('has no Accept / Decline sheet: there is nothing to decide', () => {
    expect(supportsActionSheet({ type: 'payout_setup_complete', data: { bountyIds: ['b1'] } })).toBe(false);
  });
});

describe('resolveNotificationDeepLink: draft_reminder', () => {
  test('opens the Post tab, where the composer offers to continue the draft', () => {
    expect(resolveNotificationDeepLink({ type: 'draft_reminder', data: {} })).toEqual({
      kind: 'route',
      path: '/tabs/bounty-app?tab=postings',
    });
    expect(categoryForNotificationType('draft_reminder')).toBe('marketplace');
  });
});

// Senior-first poster audit (2026-11-14), fix 6: the poster's "rate your
// hunter" reminder lands on their job screen with the rating step open. The
// job screen's "Leave a review" used to push the payout receipt, which has no
// rating UI.
describe('resolveNotificationDeepLink: rating_reminder', () => {
  test('opens the poster job screen on the rating step', () => {
    const action = resolveNotificationDeepLink({ type: 'rating_reminder', data: { bountyId: 'abc-123' } });
    expect(action).toEqual({ kind: 'route', path: '/postings/abc-123?openReview=true' });
  });

  test('never routes to the payout receipt', () => {
    const action = resolveNotificationDeepLink({ type: 'rating_reminder', data: { bounty_id: 'abc-123' } });
    expect(action.kind === 'route' && action.path).not.toMatch(/payout/);
    expect(action).toEqual({ kind: 'route', path: '/postings/abc-123?openReview=true' });
  });
});

// PostHog Support: "Bounty support replied" (support-reply-webhook) opens that
// conversation, never the poster↔hunter chat and never the action sheet.
describe('resolveNotificationDeepLink: support_reply', () => {
  test('opens the support conversation', () => {
    expect(resolveNotificationDeepLink({ type: 'support_reply', data: { ticketId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' } })).toEqual({
      kind: 'route',
      path: '/support/a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
    });
    expect(categoryForNotificationType('support_reply')).toBe('messages');
  });

  test('without a ticket id, the support list', () => {
    expect(resolveNotificationDeepLink({ type: 'support_reply', data: {} })).toEqual({ kind: 'route', path: '/support' });
  });

  test('a conversationId never sends it to the job chat', () => {
    expect(resolveNotificationDeepLink({ type: 'support_reply', data: { ticketId: 't', conversationId: 'c' } })).toEqual({
      kind: 'route',
      path: '/support/t',
    });
  });

  test('no Reply/Accept action sheet', () => {
    expect(supportsActionSheet({ type: 'support_reply' })).toBe(false);
  });
});

// #1235: read as a person's own notification, these opened a dispute screen
// with no dispute, the operator's own wallet, or nothing. The payloads are what
// the live senders write (fn_notify_admins adds adminAlert, type and severity).
describe('resolveNotificationDeepLink: alerts for the operator', () => {
  const BOUNTY = '23bd6e5d-4403-48f0-b659-81c27f7af2c5';
  const CASES: [string, string, Record<string, unknown>, string, string][] = [
    ['a flagged listing', 'moderation_alert', { adminAlert: true, alert_id: 'a', bounty_id: BOUNTY }, `/admin/moderation/${BOUNTY}`, 'moderation/[id].tsx'],
    ['a flag with no listing', 'moderation_alert', { adminAlert: true, alert_id: 'a' }, '/admin/moderation', 'moderation.tsx'],
    ['a report', 'moderation_alert', { adminAlert: true, report_id: 'r', bountyId: BOUNTY }, '/admin/reports', 'reports.tsx'],
    ['an escalated dispute', 'dispute_escalated', { adminAlert: true, disputeId: 'd1', bountyId: BOUNTY }, '/admin/disputes/d1', 'disputes/[id].tsx'],
    ['a release waiting on a decision', 'reconciliation_alert', { adminAlert: true, ops_alert: true, alertKey: `release-held:${BOUNTY}`, bountyId: BOUNTY }, '/admin/release-reviews', 'release-reviews.tsx'],
    ['a large release', 'reconciliation_alert', { adminAlert: true, ops_alert: true, alertKey: `release-large:${BOUNTY}`, bountyId: BOUNTY }, '/admin/command-center', 'command-center.tsx'],
    ['a failing job', 'reconciliation_alert', { adminAlert: true, ops_alert: true, alertKey: 'drain-notifications-outbox' }, '/admin/command-center', 'command-center.tsx'],
    ['a stalled job or dispute', 'reconciliation_alert', { adminAlert: true, ops_alert: true, trust_review: true }, '/admin/review-actions', 'review-actions.tsx'],
    ['a money finding', 'reconciliation_alert', { adminAlert: true, finding_id: 'f' }, '/admin/balance-reconciliation', 'balance-reconciliation.tsx'],
    ['the daily money digest, which has no flag', 'reconciliation_digest', { digest: true, total: 4 }, '/admin/balance-reconciliation', 'balance-reconciliation.tsx'],
    ['an alert from before the flag existed', 'reconciliation_alert', {}, '/admin/today', 'today.tsx'],
    ['a kind this app does not know', 'something_new', { adminAlert: true, bountyId: BOUNTY }, '/admin/today', 'today.tsx'],
  ];

  test.each(CASES)('%s', (_name, type, data, path, file) => {
    expect(resolveNotificationDeepLink({ type, data })).toEqual({ kind: 'route', path });
    expect(supportsActionSheet({ type, data })).toBe(false);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nodePath = require('path') as typeof import('path');
    expect(fs.existsSync(nodePath.resolve(__dirname, '../../app/admin', file))).toBe(true);
  });

  test('a dispute a person is part of still opens their dispute', () => {
    expect(resolveNotificationDeepLink({ type: 'dispute_escalated', data: { bountyId: BOUNTY, disputeId: 'd1' } })).toEqual({
      kind: 'route',
      path: `/bounty/${BOUNTY}/dispute`,
    });
  });
});

describe('resolveNotificationDeepLink: admin_nudge (operator reminder, OPS-03)', () => {
  // The outbox data admin_send_nudge wrote on staging on 2026-12-11 (push data
  // is this object verbatim), with the template swapped per case.
  const payload = (template: string) => ({
    type: 'admin_nudge',
    nudgeId: '4837d56a-9413-46f7-ad8d-b4e62d53487d',
    bountyId: '23bd6e5d-4403-48f0-b659-81c27f7af2c5',
    template,
    skipInApp: true,
  });
  const ID = '23bd6e5d-4403-48f0-b659-81c27f7af2c5';

  test.each([
    ['poster_unopened_offers', `/tabs/bounty-app?tab=messages&initialTab=requests&bountyId=${ID}`],
    ['poster_no_offers', `/postings/${ID}?openEdit=true`],
    ['poster_review_waiting', `/postings/${ID}/review-and-verify`],
    ['helper_silent', `/in-progress/${ID}/hunter`],
    ['cancel_request', `/bounty/${ID}/cancellation-response`],
    ['some_future_template', `/bounty/${ID}?source=notification`],
  ])('%s opens %s', (template, path) => {
    const data = payload(template);
    // Push tap: notification-context passes { type: data.type, data }.
    expect(resolveNotificationDeepLink({ type: data.type, data })).toEqual({ kind: 'route', path });
    // Bell row: same data, category from the row.
    expect(resolveNotificationDeepLink({ type: 'admin_nudge', category: 'marketplace', data })).toEqual({ kind: 'route', path });
  });

  test('every target path is a real expo-router screen', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require('path') as typeof import('path');
    const app = path.resolve(__dirname, '../../app');
    const files: Record<string, string> = {
      poster_unopened_offers: 'tabs/bounty-app.tsx',
      poster_no_offers: 'postings/[bountyId]/index.tsx',
      poster_review_waiting: 'postings/[bountyId]/review-and-verify.tsx',
      helper_silent: 'in-progress/[bountyId]/hunter/index.tsx',
      cancel_request: 'bounty/[id]/cancellation-response.tsx',
    };
    for (const [template, file] of Object.entries(files)) {
      const action = resolveNotificationDeepLink({ type: 'admin_nudge', data: payload(template) });
      expect(action.kind).toBe('route');
      expect(fs.existsSync(path.join(app, file))).toBe(true);
    }
  });

  test('without a bountyId it goes nowhere rather than somewhere wrong', () => {
    expect(resolveNotificationDeepLink({ type: 'admin_nudge', data: { template: 'helper_silent' } })).toEqual({ kind: 'none' });
  });

  test('opens its screen directly, never the Accept / Decline sheet', () => {
    expect(categoryForNotificationType('admin_nudge')).toBe('marketplace');
    expect(supportsActionSheet({ type: 'admin_nudge', data: payload('poster_unopened_offers') })).toBe(false);
  });
});

// "Ready to hire <helper>?" after a job chat goes quiet (fn_remind_hire_in_app).
describe('resolveNotificationDeepLink: hire_in_app_reminder', () => {
  const base = { bountyId: 'job-1', conversationId: 'conv-1' };

  test('is a marketplace notice', () => {
    expect(categoryForNotificationType('hire_in_app_reminder')).toBe('marketplace');
  });

  test('opens the poster job page, where offers are accepted', () => {
    expect(
      resolveNotificationDeepLink({ type: 'hire_in_app_reminder', data: { ...base, role: 'poster', hasOffer: false } })
    ).toEqual({ kind: 'route', path: '/postings/job-1' });
    expect(
      resolveNotificationDeepLink({ type: 'hire_in_app_reminder', data: { ...base, role: 'poster', hasOffer: true } })
    ).toEqual({ kind: 'route', path: '/postings/job-1' });
  });

  test('opens the helper chat when their offer is waiting', () => {
    expect(
      resolveNotificationDeepLink({ type: 'hire_in_app_reminder', data: { ...base, role: 'helper', hasOffer: true } })
    ).toEqual({ kind: 'conversation', conversationId: 'conv-1' });
  });

  test('opens the job page with the offer button when the helper has no offer yet', () => {
    expect(
      resolveNotificationDeepLink({ type: 'hire_in_app_reminder', data: { ...base, role: 'helper', hasOffer: false } })
    ).toEqual({ kind: 'route', path: '/bounty/job-1?source=notification' });
  });

  test('offers no Accept / Decline sheet', () => {
    expect(supportsActionSheet({ type: 'hire_in_app_reminder', data: { ...base, role: 'poster' } })).toBe(false);
  });
});
