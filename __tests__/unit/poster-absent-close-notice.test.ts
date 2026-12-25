/**
 * The poster is told when the absent-poster sweep closes their job
 * (G-03, #1196; 20261223150000_notify_poster_when_absent_sweep_closes.sql).
 *
 * Behaviour runs against real Postgres in
 * scripts/verify-poster-absent-close-notice-pglite.mjs (CI runs every
 * scripts/verify-*-pglite harness). These checks pin what that script can't
 * see: the notice reuses a type the app and the worker already know, it is
 * emailed (many of these posters have no push token), and a tap opens the job.
 */
import * as fs from 'fs';
import * as path from 'path';

import { categoryForNotificationType } from '../../lib/config/notification-taxonomy';
import { resolveNotificationDeepLink } from '../../lib/services/notification-deep-links';
import { isEmailFallbackType, isEmailSuppressedType } from '../../supabase/functions/process-notification/email-fallback';

const ROOT = path.join(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const code = (sql: string) =>
  sql
    .split('\n')
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n');

const NAME = '20261223150000_notify_poster_when_absent_sweep_closes';
const migration = code(read(`supabase/migrations/${NAME}.sql`));
const processNotification = read('supabase/functions/process-notification/index.ts');

describe('the notice uses a type that is already wired end to end', () => {
  test('marketplace, in the app and in the worker', () => {
    expect(categoryForNotificationType('stale_bounty')).toBe('marketplace');
    expect(processNotification).toMatch(/stale_bounty:\s*'marketplace'/);
  });

  test('it is emailed: not suppressed, and not a push-only fallback type', () => {
    expect(isEmailSuppressedType('stale_bounty')).toBe(false);
    expect(isEmailFallbackType('stale_bounty')).toBe(false);
  });

  test('the type is already allowed, so the migration adds no constraint', () => {
    expect(migration).not.toMatch(/notifications_type_check/);
    expect(read('supabase/migrations/20260912143515_bounty_quality_score_and_poster_nudges.sql')).toMatch(/'stale_bounty'/);
  });

  test('a tap opens the job, which sends the poster to their own page', () => {
    expect(
      resolveNotificationDeepLink({ type: 'stale_bounty', data: { bountyId: 'b-1', type: 'stale_bounty', reason: 'poster_absent' } })
    ).toEqual({ kind: 'route', path: '/bounty/b-1?source=notification' });
  });
});

describe('the trigger', () => {
  test('writes the payload the worker reads: type, reason and bountyId', () => {
    expect(migration).toMatch(/'type', 'stale_bounty'/);
    expect(migration).toMatch(/'reason', 'poster_absent'/);
    expect(migration).toMatch(/'bountyId', NEW\.id/);
  });

  test('fires only on the sweep\'s own write, not on a later archive of a flagged bounty', () => {
    expect(migration).toMatch(/NEW\.stale_detected_at IS NOT DISTINCT FROM OLD\.stale_detected_at/);
    expect(migration).toMatch(/OLD\.status::text IS NOT DISTINCT FROM 'archived'/);
  });

  test('clients cannot call it', () => {
    for (const role of ['PUBLIC', 'anon', 'authenticated']) {
      expect(migration).toContain(`REVOKE ALL ON FUNCTION public.fn_notify_poster_on_absent_close() FROM ${role};`);
    }
  });

  test('never blocks the sweep\'s archive', () => {
    expect(migration).toMatch(/EXCEPTION WHEN OTHERS THEN\s+RAISE WARNING[\s\S]*RETURN NEW;/);
  });

  test('both rollback files drop the trigger and the function', () => {
    for (const env of ['staging', 'production']) {
      const down = code(read(`supabase/rollbacks/${env}/${NAME}.down.sql`));
      expect(down).toMatch(/DROP TRIGGER IF EXISTS trg_bounties_notify_poster_on_absent_close ON public\.bounties;/);
      expect(down).toMatch(/DROP FUNCTION IF EXISTS public\.fn_notify_poster_on_absent_close\(\);/);
    }
  });
});
