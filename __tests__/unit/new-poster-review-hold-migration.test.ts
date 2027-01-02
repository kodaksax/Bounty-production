/**
 * Review hold for listings from posters with no track record
 * (20270102090000_new_poster_listing_review_hold.sql).
 *
 * Behaviour runs against real Postgres in
 * scripts/verify-new-poster-review-hold.mjs. These checks pin the contracts
 * that script cannot see: the hold reuses the existing flag path instead of a
 * new visibility rule, the rollback restores production's text, and the
 * write-time signals stay in step with the sweep.
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const stripSqlComments = (sql: string) =>
  sql
    .split('\n')
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n');

const NAME = '20270102090000_new_poster_listing_review_hold';
const migration = read(`supabase/migrations/${NAME}.sql`);
const code = stripSqlComments(migration);
const rollback = read(`supabase/rollbacks/production/${NAME}.down.sql`);

const fnBody = (sql: string, name: string) => {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  expect(start).toBeGreaterThan(-1);
  return sql.slice(start, sql.indexOf('$function$;', start));
};

describe('the hold reuses the existing flag path', () => {
  test('it only changes the threshold moderation_apply_signals flags at', () => {
    const body = fnBody(code, 'moderation_apply_signals');
    expect(body).toMatch(/key = 'signal_score_new_poster' AND enabled/);
    expect(body).toMatch(/NOT public\.fn_poster_has_track_record\(p_bounty_id\)/);
    expect(body).toMatch(/v_threshold := v_hold;/);
    // Still the one system transition: flagged, never hidden or removed.
    expect(body).toMatch(/moderation_transition_allowed\(v_state, 'flagged', 'system'\)/);
    expect(body).not.toMatch(/'hidden'|'removed'/);
  });

  test('no new visibility rule: the feed keeps using fn_bounty_moderation_visible as it is', () => {
    expect(code).not.toMatch(/fn_bounty_moderation_visible/);
    expect(code).not.toMatch(/search_bounties_nearby|public_bounties/);
    expect(code).not.toMatch(/CREATE POLICY|ALTER POLICY|DROP POLICY/);
  });

  test('an approval still sticks: the early return for approved listings is unchanged', () => {
    const body = fnBody(code, 'moderation_apply_signals');
    expect(body).toMatch(/IF v_state = 'approved' AND cardinality\(v_new_types\) = 0 THEN\s+RETURN;/);
  });

  test('a track record is the credibility facts other than a human approval, or an internal account', () => {
    const body = fnBody(code, 'fn_poster_has_track_record');
    expect(body).toMatch(/array_remove\(public\.fn_bounty_credibility_signals\(p_bounty_id\), 'human_approved'\)/);
    expect(body).toMatch(/COALESCE\(p\.is_internal, false\)/);
  });

  test('the switch is a threshold row that can be disabled without a deploy', () => {
    expect(code).toMatch(/INSERT INTO public\.moderation_alert_thresholds/);
    expect(code).toMatch(/'signal_score_new_poster'/);
    expect(code).toMatch(/ON CONFLICT \(key\) DO NOTHING/);
  });
});

describe('write-time account signals match the sweep', () => {
  test('the trigger adds them and the sweep is not redefined', () => {
    expect(fnBody(code, 'trg_moderation_scan_bounty')).toMatch(/public\.moderation_scan_new_poster\(NEW\.id\)/);
    expect(code).not.toMatch(/FUNCTION public\.run_moderation_sweep/);
  });

  test('same types, weights and threshold row as run_moderation_sweep', () => {
    const body = fnBody(code, 'moderation_scan_new_poster');
    expect(body).toMatch(/'type', 'new_account_high_value', 'severity', 'medium', 'weight', 2/);
    expect(body).toMatch(/'type', 'new_account_multi_post', 'severity', 'medium', 'weight', 2/);
    expect(body).toMatch(/key = 'new_account_value' AND enabled/);
  });
});

describe('pushes see the hold at insert', () => {
  test('the scan trigger sorts before the push triggers (AFTER triggers fire in name order)', () => {
    const scan = 'moderation_scan_bounty';
    for (const push of [
      'trg_bounties_notify_radius_matched',
      'trg_bounties_notify_service_area',
      'trg_bounties_notify_zip_matched',
    ]) {
      expect(scan < push).toBe(true);
    }
    expect(migration).toMatch(/moderation_scan_bounty runs before trg_bounties_notify_\*/);
  });
});

describe('grants, transaction and rollback', () => {
  test('helpers are closed to the app roles', () => {
    for (const fn of ['fn_poster_has_track_record(uuid)', 'moderation_scan_new_poster(uuid)']) {
      expect(code).toContain(`REVOKE ALL ON FUNCTION public.${fn} FROM PUBLIC;`);
      expect(code).toContain(`REVOKE ALL ON FUNCTION public.${fn} FROM anon, authenticated;`);
    }
  });

  test('migration and rollback each run in one transaction', () => {
    for (const sql of [code, stripSqlComments(rollback)]) {
      expect(sql.trim().startsWith('BEGIN;')).toBe(true);
      expect(sql.trim().endsWith('COMMIT;')).toBe(true);
    }
  });

  test('the rollback restores both bodies without the hold and removes what the migration added', () => {
    const rb = stripSqlComments(rollback);
    expect(fnBody(rb, 'moderation_apply_signals')).not.toMatch(/signal_score_new_poster|fn_poster_has_track_record/);
    expect(fnBody(rb, 'trg_moderation_scan_bounty')).not.toMatch(/moderation_scan_new_poster/);
    expect(rb).toMatch(/DROP FUNCTION IF EXISTS public\.moderation_scan_new_poster\(uuid\);/);
    expect(rb).toMatch(/DROP FUNCTION IF EXISTS public\.fn_poster_has_track_record\(uuid\);/);
    expect(rb).toMatch(/DELETE FROM public\.moderation_alert_thresholds WHERE key = 'signal_score_new_poster';/);
  });

  test('outside the marked lines the new bodies are the rollback bodies', () => {
    const unmarked = (s: string) =>
      s
        .split('\n')
        .filter((l) => !/review hold/.test(l))
        .join('\n');
    // The trigger gains only marked lines and one call.
    const before = fnBody(rollback, 'trg_moderation_scan_bounty');
    const after = fnBody(migration, 'trg_moderation_scan_bounty')
      .replace(/\n  v_signals := v_signals \|\| public\.moderation_scan_new_poster\(NEW\.id\);\n/, '\n')
      .replace(/\n  -- next sweep, so a hold can apply before the listing reaches the feed\.\n/, '\n');
    expect(unmarked(after).replace(/\n{3,}/g, '\n\n')).toBe(unmarked(before).replace(/\n{3,}/g, '\n\n'));
  });
});
