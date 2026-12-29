/**
 * supabase/migrations/20261229160000_refuse_posts_from_outdated_ios_builds.sql
 *
 * iOS builds made before the update gate (2.1.3 and older) never get it over
 * the air, and 2.1.4 (107) only runs it after a second cold start. This
 * migration is the server-side backstop: new posts from iOS builds below
 * app_version_policy.ios_post_minimum_build are refused, using the build
 * number iOS puts in its User-Agent. It ships switched off.
 *
 * The SQL is exercised end to end by scripts/verify-outdated-ios-post-block-pglite.mjs,
 * which the last test runs when @electric-sql/pglite is installed (or
 * PGLITE_DIR points at it). The rest pins the contracts.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const NAME = '20261229160000_refuse_posts_from_outdated_ios_builds';
const SQL = read(`supabase/migrations/${NAME}.sql`);
// The statements without the header comment (which shows how to turn it on).
const CODE = SQL.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');

describe('server-side block on posts from outdated iOS builds', () => {
  it('ships switched off: a nullable column with no default', () => {
    expect(SQL).toContain('ADD COLUMN IF NOT EXISTS ios_post_minimum_build integer;');
    expect(SQL).not.toMatch(/ios_post_minimum_build integer[^;]*DEFAULT/);
    expect(CODE).not.toMatch(/UPDATE public\.app_version_policy/);
  });

  it('only checks client inserts, behind the same kill switch as the gate', () => {
    expect(SQL).toContain("IF COALESCE(auth.role(), '') <> 'authenticated' THEN");
    expect(SQL).toContain('IF v_min_build IS NULL OR v_enabled IS NOT TRUE THEN');
    expect(SQL).toMatch(/CREATE TRIGGER a00_bounties_refuse_outdated_ios_client\s+BEFORE INSERT ON public\.bounties/);
    expect(SQL).not.toMatch(/BEFORE INSERT OR UPDATE ON public\.bounties/);
  });

  it('reads the build from the iOS CFNetwork User-Agent and fails open otherwise', () => {
    expect(SQL).toContain("'^[^/ ]{1,64}/([0-9]{1,9}) CFNetwork/'");
    expect(SQL).toContain("current_setting('request.headers', true)");
    expect(SQL).toContain('RETURN NEW;  -- unreadable headers: fail open');
  });

  it('refuses with a message the app will not route to the service-role relay', () => {
    const msg = SQL.match(/RAISE EXCEPTION '([^']+)'/)?.[1] ?? '';
    expect(msg).toMatch(/App Store/);
    // lib/services/bounty-service.ts retries through the relay on these words.
    expect(msg).not.toMatch(/row level security|RLS|permission denied|not authorized/i);
    expect(SQL).toContain("HINT = 'app_update_required'");
    expect(SQL).toContain("ERRCODE = 'check_violation'");
  });

  it('has a rollback for each environment', () => {
    for (const env of ['production', 'staging']) {
      const down = read(`supabase/rollbacks/${env}/${NAME}.down.sql`);
      expect(down).toContain('DROP TRIGGER IF EXISTS a00_bounties_refuse_outdated_ios_client ON public.bounties;');
      expect(down).toContain('DROP COLUMN IF EXISTS ios_post_minimum_build;');
    }
  });

  it('matches the User-Agents seen from real builds', () => {
    const re = /^[^/ ]{1,64}\/([0-9]{1,9}) CFNetwork\//;
    expect('BOUNTY/107 CFNetwork/3896.200.61 Darwin/27.2.0'.match(re)?.[1]).toBe('107');
    expect('BOUNTY/118 CFNetwork/1410.1 Darwin/22.6.0'.match(re)?.[1]).toBe('118');
    expect('okhttp/4.12.0'.match(re)).toBeNull();
    expect('Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X)'.match(re)).toBeNull();
    expect('Deno/2.1.4 (variant; SupabaseEdgeRuntime/1.0)'.match(re)).toBeNull();
  });
});

describe('PGlite end-to-end', () => {
  let pgliteDir: string | null = null;
  try {
    pgliteDir = process.env.PGLITE_DIR ?? path.dirname(require.resolve('@electric-sql/pglite/package.json'));
  } catch {
    pgliteDir = null;
  }
  const run = pgliteDir && fs.existsSync(pgliteDir) ? it : it.skip;

  run('scripts/verify-outdated-ios-post-block-pglite.mjs passes', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/verify-outdated-ios-post-block-pglite.mjs')], {
      env: process.env,
      encoding: 'utf8',
      timeout: 280_000,
    });
    expect(out).toMatch(/ 0 failed/);
  }, 300_000);
});
