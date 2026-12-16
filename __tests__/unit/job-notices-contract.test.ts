/**
 * The notices written by 20261216140000 and 20261216140100 (#1188, #1189,
 * #1190, #1191, #1234), seen from the app: each type is one the bell accepts,
 * has a category on both sides, and opens the screen for the next step.
 *
 * The notices themselves are checked against a real Postgres in
 * scripts/verify-job-notices-pglite.mjs.
 */
import fs from 'fs';
import path from 'path';
import { categoryForNotificationType } from '../../lib/config/notification-taxonomy';
import { resolveNotificationDeepLink, supportsActionSheet } from '../../lib/services/notification-deep-links';

const read = (p: string) => fs.readFileSync(path.join(__dirname, '../..', p), 'utf8').replace(/\r\n/g, '\n');
const endings = read('supabase/migrations/20261216140000_job_ending_notices.sql');
const payments = read('supabase/migrations/20261216140100_payment_notices.sql');
const sent = `${endings}\n${payments}`;

/** The newest list of types the notifications table accepts. */
function acceptedTypes(): string[] {
  const dir = path.join(__dirname, '../../supabase/migrations');
  const lists = fs
    .readdirSync(dir)
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .flatMap((sql) => sql.match(/notifications_type_check\s+CHECK\s*\(\s*\(?type[\s\S]*?\);/g) ?? []);
  const newest: string = lists[lists.length - 1] ?? '';
  return Array.from(newest.matchAll(/'([a-z_]+)'/g), (m: RegExpMatchArray) => m[1]);
}

const BOUNTY = '11111111-1111-4111-8111-111111111111';
const opens = (type: string, data: Record<string, unknown> = {}) =>
  resolveNotificationDeepLink({ type, data: { bountyId: BOUNTY, ...data } as never });

describe('job notices', () => {
  const types = Array.from(
    new Set([
      ...Array.from(sent.matchAll(/'type',\s*'([a-z_]+)'/g), (m) => m[1]),
      ...Array.from(sent.matchAll(/(?:THEN|ELSE) '(payment|payout_setup_required)'/g), (m) => m[1]),
    ])
  ).sort();

  it('cover the moments they are for', () => {
    expect(types).toEqual([
      'cancellation_accepted',
      'cancellation_rejected',
      'completion',
      'dispute_resolved',
      'payment',
      'payout_setup_required',
      'rating_reminder',
      'review_needed',
      'update',
    ]);
  });

  it('use types the bell stores and both sides can sort', () => {
    const accepted = acceptedTypes();
    expect(accepted.length).toBeGreaterThan(40);
    const worker = read('supabase/functions/process-notification/index.ts');
    for (const type of types) {
      expect(accepted).toContain(type);
      const category = categoryForNotificationType(type);
      expect(worker).toMatch(new RegExp(`\\b${type}: '${category}'`));
    }
  });

  it('open the screen for the next step', () => {
    const job = { kind: 'route', path: `/bounty/${BOUNTY}?source=notification` };
    expect(opens('payout_setup_required')).toEqual({ kind: 'route', path: '/wallet/connect/embedded-onboarding' });
    expect(opens('payment', { kind: 'release_held' })).toEqual(job);
    expect(opens('update', { subtype: 'job_ended' })).toEqual(job);
    expect(opens('cancellation_accepted')).toEqual(job);
    expect(opens('cancellation_rejected')).toEqual(job);
    expect(opens('completion', { subtype: 'approval' })).toEqual(job);
    expect(opens('completion', { subtype: 'rating_prompt' })).toEqual({ kind: 'route', path: `/in-progress/${BOUNTY}/hunter/payout` });
    expect(opens('dispute_resolved')).toEqual({ kind: 'route', path: `/bounty/${BOUNTY}/dispute` });
    // "Finish payout setup" goes straight there, with no sheet in between.
    expect(supportsActionSheet({ type: 'payout_setup_required' })).toBe(false);
  });

  it('never send a status name, and never promise a payment that was not made', () => {
    const copy = Array.from(sent.matchAll(/'((?:[^'\n]|'')*)'/g), (m) => m[1]);
    expect(copy.filter((s) => /status is now/i.test(s))).toEqual([]);
    // The one "on its way" to a helper sits behind the check that it was sent.
    const review = payments.slice(payments.indexOf('FUNCTION public.handle_completion_review_notification'), payments.indexOf('ALTER TABLE public.completion_submissions'));
    expect(review).toMatch(/WHEN public\.fn_bounty_payment_sent\(NEW\.bounty_id\)\s*THEN 'Your payment for "' \|\| v_title \|\| '" is on its way\.'/);
    expect(review.match(/on its way/g)).toHaveLength(1);
  });
});
