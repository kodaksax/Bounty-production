/**
 * Helpers are told what happened to their offer (Whole-Job Test, prompt 7;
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
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const code = (sql: string) =>
  sql
    .split('\n')
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n');

const migration = code(read('supabase/migrations/20261128200000_notify_offers_not_chosen.sql'));
const processNotification = read('supabase/functions/process-notification/index.ts');

const between = (from: string, to: string) => {
  const start = migration.indexOf(from);
  const end = migration.indexOf(to, start + from.length);
  if (start < 0 || end < 0) throw new Error(`migration section not found: ${from}`);
  return migration.slice(start, end);
};

const HIRE = "IF NEW.status::text = 'in_progress' AND NEW.accepted_by IS NOT NULL THEN";
const CANCEL = "ELSIF NEW.status::text = 'cancelled' THEN";
const hirePath = between(HIRE, CANCEL);
const cancelPath = between(CANCEL, 'ELSE\n      WITH closed AS');
const noticeFn = between('CREATE OR REPLACE FUNCTION public.fn_notify_offer_not_chosen(', '$function$;');
const acceptancePath = between('IF (TG_OP = \'UPDATE\' AND OLD.status = \'pending\' AND NEW.status = \'accepted\') THEN', 'RETURN NEW;');

describe('tapping the notice opens the job', () => {
  const ctx = { type: 'offer_not_chosen', data: { bountyId: 'b-1', applicationId: 'r-1', type: 'offer_not_chosen' } };

  test('no action sheet: there is nothing to decide', () => {
    expect(supportsActionSheet(ctx, { count: 1 })).toBe(false);
  });

  test('it routes to the job, which sends a helper to their own page', () => {
    expect(resolveNotificationDeepLink(ctx)).toEqual({ kind: 'route', path: '/bounty/b-1?source=notification' });
  });
});

describe('not chosen: one in-app row and one push, never an email', () => {
  test('marketplace, in the app and in the worker', () => {
    expect(categoryForNotificationType('offer_not_chosen')).toBe('marketplace');
    expect(processNotification).toMatch(/offer_not_chosen:\s*'marketplace'/);
  });

  test('the worker never emails it', () => {
    expect(isEmailSuppressedType('offer_not_chosen')).toBe(true);
  });

  test('the database writes the in-app row, unread, and tells the worker not to write another', () => {
    expect(noticeFn).toMatch(/VALUES \(p_hunter_id, 'offer_not_chosen', 'marketplace', v_title, v_body, v_data, false, 1\)/);
    expect(noticeFn).toMatch(/v_data \|\| jsonb_build_object\('skipInApp', true\)/);
    expect(processNotification).toMatch(/const skipInApp = outboxData\.skipInApp === true/);
  });

  test('never a requestId (that would show the poster Accept / Decline)', () => {
    expect(noticeFn).toMatch(/'applicationId', p_request_id/);
    expect(noticeFn).not.toMatch(/'requestId'|'request_id'/);
  });
});

describe('who is told', () => {
  test('the chosen helper is left for the RPC to accept', () => {
    expect(hirePath).toMatch(/AND br\.hunter_id <> NEW\.accepted_by/);
    expect(hirePath).toMatch(/AND br\.id IS DISTINCT FROM NEW\.accepted_request_id/);
  });

  test('only offers still pending (a withdrawn offer is a deleted row)', () => {
    expect(hirePath).toMatch(/AND br\.status = 'pending'/);
  });

  test('once per helper per job', () => {
    expect(noticeFn).toMatch(/n\.user_id = p_hunter_id AND n\.type = 'offer_not_chosen' AND n\.data ->> 'bountyId' = p_bounty_id::text/);
    expect(noticeFn).toMatch(/o\.recipients \? p_hunter_id::text/);
  });

  test('archive and delete keep the SBA-09 path, unchanged', () => {
    expect(migration).toMatch(/ELSE\n {6}WITH closed AS[\s\S]*'Application no longer available'[\s\S]*'application_bounty_closed'/);
  });

  test('clients cannot call the new functions', () => {
    expect(migration).toMatch(/REVOKE ALL ON FUNCTION public\.fn_notify_offer_not_chosen\(uuid, uuid, uuid, text, text\) FROM PUBLIC, anon, authenticated/);
    expect(migration).toMatch(/REVOKE ALL ON FUNCTION public\.fn_job_poster_first_name\(uuid\) FROM PUBLIC, anon, authenticated/);
  });
});

describe('the chosen helper is told, in plain words', () => {
  test('title is the job; body names the poster and the next step', () => {
    expect(acceptancePath).toMatch(/COALESCE\(v_job, 'You got the job'\)/);
    expect(acceptancePath).toMatch(/' chose you'/);
    expect(acceptancePath).toMatch(/'\. Next: message ' \|\| COALESCE\(v_poster, 'the poster'\) \|\| ' to agree a day and time\.'/);
    expect(acceptancePath).not.toMatch(/Bounty Accepted|application/);
  });

  test('the type and payload are unchanged, so the app still routes it', () => {
    expect(acceptancePath).toMatch(/jsonb_build_object\('bounty_id', NEW\.bounty_id, 'request_id', NEW\.id, 'type', 'acceptance'\)/);
  });

  test('no jargon', () => {
    expect("Lee chose you for 'Rake leaves in my front yard'. Next: message Lee to agree a day and time.").not.toMatch(JARGON);
  });
});

describe('a cancel: still held for the 17:00 digest, but unread and plain', () => {
  test('the notice asks the hold for an unread row, and the hold honours it', () => {
    expect(cancelPath).toMatch(/'inAppUnread', true/);
    expect(migration).toMatch(/NOT COALESCE\(\(NEW\.data ->> 'inAppUnread'\)::boolean, false\)/);
  });

  test('it stays application_bounty_closed, so SBA-09 holds it (no immediate push)', () => {
    expect(cancelPath).toMatch(/'type', 'application_bounty_closed'/);
  });

  test('copy', () => {
    expect(cancelPath).toMatch(/' cancelled'/);
    expect(cancelPath).toMatch(/'\. Your offer is closed\. Nothing was charged to you\.'/);
    expect("Lee cancelled 'Rake leaves in my front yard'. Your offer is closed. Nothing was charged to you.").not.toMatch(JARGON);
  });
});

describe('the type list', () => {
  const list = (sql: string) => {
    const start = sql.indexOf('ADD CONSTRAINT notifications_type_check');
    const body = sql.slice(start, sql.indexOf(']::text[]', start));
    return Array.from(body.matchAll(/'([a-z_]+)'/g), (m) => m[1]);
  };

  test("is the repo's list (20261027120000) plus moderation_alert and offer_not_chosen, not the live one", () => {
    const proof = code(read('supabase/migrations/20261027120000_bounty_proof_pages.sql'));
    expect(list(proof).length).toBeGreaterThan(40);
    // moderation_alert: 20261106200100, live on staging and production since
    // 2026-11-07 but not on main. moderation-sweep sends it.
    expect(list(migration)).toEqual([...list(proof), 'moderation_alert', 'offer_not_chosen']);
  });
});

describe('not-chosen copy', () => {
  test('the sentence, with the name and job filled in', () => {
    expect(noticeFn).toMatch(/' chose someone else'/);
    expect(noticeFn).toMatch(/' for ''' \|\| btrim\(p_job_title\) \|\| ''''/);
    expect(noticeFn).toMatch(/'\. Your offer is closed\.'/);
  });

  test('no jargon in what the helper reads', () => {
    expect("Lee chose someone else for 'Rake leaves in my front yard'. Your offer is closed.").not.toMatch(JARGON);
    expect('The poster chose someone else. Your offer is closed.').not.toMatch(JARGON);
  });
});

const pgliteDir = process.env.PGLITE_DIR;
(pgliteDir ? test : test.skip)('real Postgres: fails on the old functions, passes on the migration', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/verify-offer-not-chosen-pglite.mjs')], {
    env: { ...process.env, PGLITE_DIR: pgliteDir },
    encoding: 'utf8',
    timeout: 240_000,
  });
  expect(out).toMatch(/Before the migration \(staging today\): [1-9]\d* of \d+ checks fail/);
  expect(out).toMatch(/After the migration: (\d+) of \1 checks pass/);
}, 300_000);
