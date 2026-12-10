/**
 * Source contract for SEC-04 / SEC-11. Cheap guards that keep the fixes from
 * quietly regressing; the behaviour itself is covered by admin-auth-shared.test.ts
 * and by the staging script.
 *
 *   1. Every admin edge function authenticates through requireAdmin() and has
 *      no private copy of the admin check (and no `roles` array fallback).
 *   2. No edge function compares a presented secret with ===/!==.
 *   3. The three escrow functions and the admin policies no longer read the
 *      JWT admin claim themselves (the migrations hold the patch).
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const FN_DIR = path.join(ROOT, 'supabase', 'functions');
const read = (p: string) => fs.readFileSync(p, 'utf8');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'generated') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (/\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

const ADMIN_FUNCTIONS = ['admin-profiles', 'admin-review-id', 'admin-verifications-list', 'admin-withdrawals', 'reconciliation'];

describe('admin edge functions share one admin check', () => {
  it.each(ADMIN_FUNCTIONS)('%s uses requireAdmin from _shared/admin-auth.ts', (fn) => {
    const src = read(path.join(FN_DIR, fn, 'index.ts'));
    expect(src).toMatch(/import \{[^}]*\brequireAdmin\b[^}]*\} from '\.\.\/_shared\/admin-auth\.ts'/);
    expect(src).toMatch(/requireAdmin\(/);
  });

  it.each(ADMIN_FUNCTIONS)('%s has no private role check and no roles-array fallback', (fn) => {
    const src = read(path.join(FN_DIR, fn, 'index.ts'));
    expect(src).not.toMatch(/app_metadata\??\.roles/);
    expect(src).not.toMatch(/hasAdminRole/);
    expect(src).not.toMatch(/app_metadata\??\.role\s*(===|!==)/);
    expect(src).not.toMatch(/app_metadata as \{ role/);
  });

  it('no edge function anywhere reads app_metadata.roles', () => {
    for (const f of sourceFiles(FN_DIR)) {
      // Comments may explain why `roles` is gone; code may not read it.
      const code = read(f)
        .split(/\r?\n/)
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .join('\n');
      expect([path.relative(FN_DIR, f), /app_metadata\??\.roles/.test(code)]).toEqual([path.relative(FN_DIR, f), false]);
    }
  });
});

describe('edge functions never compare a presented secret with ===', () => {
  // Credential-ish names. Comparing these with ===/!== is the bug.
  const SECRET_NAME = /(serviceRoleKey|SERVICE_ROLE_KEY|serviceKey|cronSecret|CRON_SECRET)/;
  const BAD = [
    new RegExp(`(===|!==)\\s*[\\w.]*${SECRET_NAME.source}`),
    new RegExp(`${SECRET_NAME.source}[\\w.]*\\s*(===|!==)`),
    /(===|!==)\s*`Bearer \$\{/,
    /(===|!==)\s*\[\s*'Bearer'/,
  ];

  it('has no ===/!== against service-role keys, cron secrets or Bearer strings', () => {
    const offenders: string[] = [];
    for (const f of sourceFiles(FN_DIR)) {
      const rel = path.relative(FN_DIR, f).replace(/\\/g, '/');
      if (rel === '_shared/secret-compare.ts') continue;
      read(f).split(/\r?\n/).forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return;
        if (BAD.some((re) => re.test(line))) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it.each([
    ['moderation-sweep', 'bearerMatchesSecret'],
    ['process-analytics-person', 'bearerMatchesSecret'],
    ['process-notification', 'bearerMatchesSecret'],
    ['send-expo-push', 'secretMatches'],
    ['send-notification-email', 'secretMatches'],
    ['geocode-bounties', 'secretMatches'],
    ['expire-bounty-requests', 'secretMatches'],
    ['reconciliation', 'secretMatches'],
    ['admin-withdrawals', 'secretMatches'],
  ])('%s checks its credential with %s from _shared/secret-compare.ts', (fn, helper) => {
    const src = read(path.join(FN_DIR, fn, 'index.ts'));
    expect(src).toContain(`../_shared/secret-compare.ts`);
    expect(src).toContain(`${helper}(`);
  });
});

describe('migrations: admin checks go through is_admin()', () => {
  const MIG = path.join(ROOT, 'supabase', 'migrations');
  const policies = read(path.join(MIG, '20261209130000_admin_policies_use_is_admin.sql'));
  const functions = read(path.join(MIG, '20261209130100_admin_functions_use_is_admin.sql'));
  const flag = read(path.join(MIG, '20261209130200_admin_mfa_aal2_flag.sql'));

  it('policy migration fails itself if any policy still reads the claim', () => {
    expect(policies).toMatch(/~ 'app_metadata'/);
    expect(policies).toMatch(/RAISE EXCEPTION E'admin policies still read the JWT claim directly/);
  });

  it('policy migration scopes admin-only policies TO authenticated (anon has no is_admin EXECUTE)', () => {
    expect(policies).toMatch(/ALTER POLICY %I ON public\.%I TO authenticated/);
    expect(policies).toMatch(/ratings_select_reputation_anon[\s\S]*TO anon/);
  });

  it('function migration patches in place and aborts unless exactly one check is found', () => {
    expect(functions).toMatch(/pg_get_functiondef/);
    expect(functions).toMatch(/expected exactly one admin-claim check/);
    for (const fn of ['fn_close_dispute_hold', 'fn_refund_wallet_escrow_for_dispute', 'fn_release_wallet_escrow_for_dispute']) {
      expect(functions).toContain(`public.${fn}(`);
    }
    // The escrow functions keep their `auth.role() = 'authenticated'` gate: only the expression is swapped.
    expect(functions).toContain("NOT public.is_admin()");
    // The staging-only (uuid, text) overload is deliberately not in the patch list.
    expect(functions).not.toMatch(/'public\.fn_close_dispute_hold\(uuid/);
  });

  it('the flag ships OFF and the setter has a lockout guard', () => {
    expect(flag).toMatch(/VALUES \(true, false\)/);
    expect(flag).toMatch(/require_aal2 boolean\s+NOT NULL DEFAULT false/);
    expect(flag).toMatch(/refusing to require aal2/);
    expect(flag).toMatch(/GRANT EXECUTE ON FUNCTION public\.admin_set_require_aal2\(boolean, boolean\) TO service_role/);
    expect(flag).not.toMatch(/GRANT EXECUTE ON FUNCTION public\.admin_set_require_aal2[^;]*(authenticated|anon)/);
  });

  it('is_admin() tests the claim first (CASE), then live record, then aal', () => {
    const body = flag.slice(flag.indexOf('CREATE OR REPLACE FUNCTION public.is_admin()'));
    const iClaim = body.indexOf("auth.jwt() -> 'app_metadata' ->> 'role'");
    const iLive = body.indexOf('FROM auth.users u');
    const iAal = body.indexOf("auth.jwt() ->> 'aal'");
    expect(iClaim).toBeGreaterThan(-1);
    expect(iLive).toBeGreaterThan(iClaim);
    expect(iAal).toBeGreaterThan(iLive);
    expect(body).toMatch(/SELECT CASE/);
  });

  it('keeps 42501 for non-admins in admin_assert_role and does not name the helper admin_*', () => {
    expect(flag).toMatch(/RAISE EXCEPTION 'admin role required' USING ERRCODE = '42501'/);
    expect(flag).not.toMatch(/FUNCTION public\.admin_mfa/);
  });
});
