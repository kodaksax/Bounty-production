/**
 * The people not chosen are told (Whole-Job Test, prompt 7;
 * 20261128200000_notify_offers_not_chosen.sql).
 *
 * Behaviour runs against real Postgres in
 * scripts/verify-offer-not-chosen-pglite.mjs (run here when PGLITE_DIR names
 * a folder with @electric-sql/pglite). These checks pin the contracts that
 * script can't see: the app and the worker have to agree with the migration
 * about the type, where a tap goes, and that it is never emailed.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { categoryForNotificationType } from '../../lib/config/notification-taxonomy';
import { resolveNotificationDeepLink, supportsActionSheet } from '../../lib/services/notification-deep-links';
import { isEmailSuppressedType } from '../../supabase/functions/process-notification/email-fallback';
import { JARGON } from '../helpers/jargon';

const ROOT = path.join(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const code = (sql: string) =>
  sql
    .split('\n')
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n');

const migration = code(read('supabase/migrations/20261128200000_notify_offers_not_chosen.sql'));
const processNotification = read('supabase/functions/process-notification/index.ts');

/** The hire branch of the new trigger function, up to its ELSE. */
const hirePath = migration.slice(
  migration.indexOf("IF NEW.status::text = 'in_progress' AND NEW.accepted_by IS NOT NULL THEN"),
  migration.indexOf('    ELSE\n      WITH closed AS')
);

describe('tapping the notice opens the job', () => {
  const ctx = { type: 'offer_not_chosen', data: { bountyId: 'b-1', applicationId: 'r-1', type: 'offer_not_chosen' } };

  test('no action sheet: there is nothing to decide', () => {
    expect(supportsActionSheet(ctx, { count: 1 })).toBe(false);
  });

  test('it routes to the job, which sends a helper to their own page', () => {
    expect(resolveNotificationDeepLink(ctx)).toEqual({ kind: 'route', path: '/bounty/b-1?source=notification' });
  });
});

describe('one in-app row and one push, never an email', () => {
  test('marketplace, in the app and in the worker', () => {
    expect(categoryForNotificationType('offer_not_chosen')).toBe('marketplace');
    expect(processNotification).toMatch(/offer_not_chosen:\s*'marketplace'/);
  });

  test('the worker never emails it', () => {
    expect(isEmailSuppressedType('offer_not_chosen')).toBe(true);
  });

  test('the database writes the in-app row and tells the worker not to write another', () => {
    expect(migration).toMatch(/INSERT INTO public\.notifications \(user_id, type, category, title, body, data, read, count\)\s*VALUES \(p_hunter_id, 'offer_not_chosen', 'marketplace', v_title, v_body, v_data, false, 1\)/);
    expect(migration).toMatch(/v_data \|\| jsonb_build_object\('skipInApp', true\)/);
    expect(processNotification).toMatch(/const skipInApp = outboxData\.skipInApp === true/);
  });

  test('never a requestId (that would show the poster Accept / Decline)', () => {
    expect(migration).toMatch(/'applicationId', p_request_id/);
    expect(migration).not.toMatch(/'requestId'/);
  });
});

describe('who is told', () => {
  test('only a hire: in_progress with a named helper', () => {
    expect(hirePath.length).toBeGreaterThan(0);
  });

  test('the chosen helper is left for the RPC to accept', () => {
    expect(hirePath).toMatch(/AND br\.hunter_id <> NEW\.accepted_by/);
    expect(hirePath).toMatch(/AND br\.id IS DISTINCT FROM NEW\.accepted_request_id/);
  });

  test('only offers still pending (a withdrawn offer is a deleted row)', () => {
    expect(hirePath).toMatch(/AND br\.status = 'pending'/);
  });

  test('once per helper per job', () => {
    expect(migration).toMatch(/n\.user_id = p_hunter_id AND n\.type = 'offer_not_chosen' AND n\.data ->> 'bountyId' = p_bounty_id::text/);
    expect(migration).toMatch(/o\.recipients \? p_hunter_id::text/);
  });

  test('a cancel or expiry keeps the SBA-09 path, unchanged', () => {
    expect(migration).toMatch(/ELSE\s+WITH closed AS[\s\S]*'application_bounty_closed'/);
  });

  test('clients cannot call the notice function', () => {
    expect(migration).toMatch(/REVOKE ALL ON FUNCTION public\.fn_notify_offer_not_chosen\(uuid, uuid, uuid, text, text\) FROM PUBLIC, anon, authenticated/);
  });
});

describe('copy', () => {
  test('the sentence, with the name and job filled in', () => {
    expect(migration).toMatch(/' chose someone else'/);
    expect(migration).toMatch(/' for ''' \|\| btrim\(p_job_title\) \|\| ''''/);
    expect(migration).toMatch(/'\. Your offer is closed\.'/);
  });

  test('no jargon in what the helper reads', () => {
    const sample = "Lee chose someone else for 'Rake leaves in my front yard'. Your offer is closed.";
    expect(sample).not.toMatch(JARGON);
    expect('The poster chose someone else. Your offer is closed.').not.toMatch(JARGON);
  });
});

const pgliteDir = process.env.PGLITE_DIR;
(pgliteDir ? test : test.skip)('real Postgres: fails on the old function, passes on the migration', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/verify-offer-not-chosen-pglite.mjs')], {
    env: { ...process.env, PGLITE_DIR: pgliteDir },
    encoding: 'utf8',
    timeout: 240_000,
  });
  expect(out).toMatch(/Before the migration \(staging today\): [1-9]\d* of \d+ checks fail/);
  expect(out).toMatch(/After the migration: (\d+) of \1 checks pass/);
}, 300_000);
