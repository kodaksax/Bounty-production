/**
 * SEC-01 / SEC-02 (Admin Operations Audit 2026-12-01):
 *   supabase/migrations/20261207210000_profiles_guard_insert_and_account_status.sql
 *   supabase/migrations/20261207210100_revoke_user_sessions.sql
 *   supabase/functions/admin-profiles/index.ts (auth ban + session revoke)
 *
 * The SQL is exercised end to end by scripts/verify-profiles-guard-pglite.js
 * (both environments' column defaults, negative controls, rollback). The last
 * test runs it when @electric-sql/pglite is installed (or PGLITE_DIR points at
 * it). The rest pins the contracts so a later migration cannot quietly undo
 * them.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const GUARD = read('supabase/migrations/20261207210000_profiles_guard_insert_and_account_status.sql');
const SESSIONS = read('supabase/migrations/20261207210100_revoke_user_sessions.sql');
const ADMIN_PROFILES = read('supabase/functions/admin-profiles/index.ts');

describe('SEC-01: profiles guard covers INSERT and client deletes are gone', () => {
  it('fires the guard trigger on INSERT as well as UPDATE', () => {
    expect(GUARD).toMatch(
      /CREATE TRIGGER trg_prevent_client_writes_to_protected_profile_columns\s+BEFORE INSERT OR UPDATE ON public\.profiles/
    );
  });

  it('resets server-managed columns to catalog defaults on client inserts only', () => {
    expect(GUARD).toContain("IF TG_OP = 'INSERT' THEN");
    expect(GUARD).toContain("IF COALESCE(auth.role(), '') NOT IN ('authenticated', 'anon') THEN");
    expect(GUARD).toContain('pg_get_expr(ad.adbin, ad.adrelid)');
    expect(GUARD).toContain('NEW := jsonb_populate_record(NEW, v_defaults);');
    for (const col of ['balance', 'balance_frozen', 'stripe_connect_account_id', 'verified', 'id_verification_status', 'account_status', 'role']) {
      expect(GUARD).toContain(`'${col}'`);
    }
  });

  it('keeps the service_role and bypass escape hatches', () => {
    expect(GUARD).toContain("auth.role() = 'service_role'");
    expect(GUARD).toContain("current_setting('app.bypass_profile_guard', true) = 'on'");
  });

  it('drops the self-delete policy and the DELETE grant', () => {
    expect(GUARD).toContain('DROP POLICY IF EXISTS allow_profiles_delete_self ON public.profiles;');
    expect(GUARD).toContain('REVOKE DELETE ON public.profiles FROM anon, authenticated;');
  });

  it('has no client-side profile delete left in the account deletion service', () => {
    const svc = read('lib/services/account-deletion-service.ts');
    expect(svc).not.toMatch(/from\(['"]profiles['"]\)\s*\.delete\(/);
  });
});

describe('SEC-02: account_status is server-managed and suspend/ban reach auth', () => {
  it('adds account_status to the UPDATE comparison', () => {
    expect(GUARD).toContain('OR NEW.account_status IS DISTINCT FROM OLD.account_status');
  });

  it('leaves profiles_update_own (with is_account_active) as the only UPDATE policy', () => {
    expect(GUARD).toContain('DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;');
    expect(GUARD).toContain('DROP POLICY IF EXISTS allow_profiles_update_self ON public.profiles;');
    expect(GUARD).toMatch(/policyname = 'profiles_update_own'[\s\S]*is_account_active/);
  });

  it('fn_revoke_user_sessions is backend-only', () => {
    expect(SESSIONS).toContain('SECURITY DEFINER');
    expect(SESSIONS).toContain("SET search_path TO 'public', 'pg_temp'");
    expect(SESSIONS).toContain('REVOKE EXECUTE ON FUNCTION public.fn_revoke_user_sessions(uuid) FROM anon, authenticated;');
    expect(SESSIONS).toContain('GRANT EXECUTE ON FUNCTION public.fn_revoke_user_sessions(uuid) TO service_role;');
  });

  it('admin-profiles bans at the auth level and revokes sessions', () => {
    expect(ADMIN_PROFILES).toContain("ban_duration: status === 'banned' ? BAN_DURATION : 'none'");
    expect(ADMIN_PROFILES).toContain("supabase.rpc('fn_revoke_user_sessions'");
    expect(ADMIN_PROFILES).toContain("if (status === 'active') {");
    // Restore still writes an audit row (with the auth outcome attached).
    expect(ADMIN_PROFILES).toMatch(/action_type: 'account_status_change'[\s\S]*auth_ban: auth\.ban/);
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

  run('scripts/verify-profiles-guard-pglite.js passes', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/verify-profiles-guard-pglite.js')], {
      env: process.env,
      encoding: 'utf8',
      timeout: 280_000,
    });
    expect(out).toMatch(/All checks passed/);
  }, 300_000);
});
