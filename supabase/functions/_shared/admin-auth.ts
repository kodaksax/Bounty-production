/**
 * Admin authorization for edge functions, and constant-time secret comparison.
 *
 * ONE definition of "is this caller an admin" for every admin edge function,
 * kept identical to the SQL function public.is_admin()
 * (supabase/migrations/20261209130200_admin_mfa_aal2_flag.sql):
 *
 *   1. the access token's own claim says app_metadata.role === 'admin'      AND
 *   2. the live auth.users record (what GoTrue returns for that token) still
 *      says app_metadata.role === 'admin', and is not deleted or banned       AND
 *   3. when the admin_security_config.require_aal2 flag is ON, the token is
 *      aal2 (the person completed an MFA challenge this session).
 *
 * Previously each function re-implemented the check, and also accepted an
 * `app_metadata.roles` array. SQL never did, so the same account could be an
 * admin in an edge function and not in the database (SEC-11). There is no
 * `roles` fallback here on purpose: the single source of truth is the `role`
 * string that every Supabase RLS policy and admin_* RPC already uses.
 *
 * Pure helpers (no Deno globals at import time) so jest can exercise them.
 * Constant-time secret comparison lives in ./secret-compare.ts.
 */

import { CONNECTED_APP_ERROR_CODE, connectedAppClientId } from './connected-app.ts';

// ── admin decision ──────────────────────────────────────────────────────────

export type AdminVerdict = 'ok' | 'not_admin' | 'mfa_required';

export interface AdminFacts {
  /** Claims decoded from the access token the caller presented. */
  jwtClaims: Record<string, unknown> | null;
  /** app_metadata of the live auth user (from auth.getUser, not from the token). */
  liveAppMetadata: Record<string, unknown> | null | undefined;
  bannedUntil?: string | null;
  deletedAt?: string | null;
  /** admin_security_config.require_aal2 */
  requireAal2: boolean;
  /** Epoch ms; injectable for tests. */
  now?: number;
}

/** The pure decision. Mirrors public.is_admin() clause for clause. */
export function evaluateAdmin(f: AdminFacts): AdminVerdict {
  const claimMeta = f.jwtClaims?.app_metadata as Record<string, unknown> | undefined;
  if (claimMeta?.role !== 'admin') return 'not_admin';
  if (f.liveAppMetadata?.role !== 'admin') return 'not_admin';
  if (f.deletedAt) return 'not_admin';
  if (f.bannedUntil) {
    const until = Date.parse(f.bannedUntil);
    if (!Number.isNaN(until) && until > (f.now ?? Date.now())) return 'not_admin';
  }
  if (f.requireAal2 && f.jwtClaims?.aal !== 'aal2') return 'mfa_required';
  return 'ok';
}

/** Claims of a JWT, without verifying it (auth.getUser has already verified it). */
export function decodeJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ── I/O: the shared check ───────────────────────────────────────────────────

/** The slice of a Supabase service-role client this module needs. */
export interface AdminAuthClient {
  auth: {
    getUser(token: string): Promise<{ data: { user: any } | { user: null }; error: unknown }>;
  };
  from(table: string): any;
}

export type AdminAuthFailure = {
  ok: false;
  status: 401 | 403 | 503;
  body: { error: string; code?: string };
};
export type AdminAuthSuccess = { ok: true; user: any; claims: Record<string, unknown> };

/**
 * Reads admin_security_config.require_aal2 with the service-role client.
 * A missing table (migration not applied yet) means the feature is not
 * installed, so it is OFF. Any other failure throws: the caller fails closed.
 */
export async function readRequireAal2(supabase: AdminAuthClient): Promise<boolean> {
  const { data, error } = await supabase
    .from('admin_security_config')
    .select('require_aal2')
    .eq('singleton', true)
    .maybeSingle();
  if (error) {
    const code = (error as { code?: string }).code;
    if (code === '42P01' || code === 'PGRST205') return false;
    throw error;
  }
  return data?.require_aal2 === true;
}

/**
 * Authenticate an admin caller. `authHeader` is the raw Authorization header.
 * Failures carry the HTTP status and JSON body to send; messages for the
 * existing cases are unchanged so current clients keep working.
 */
export async function requireAdmin(
  supabase: AdminAuthClient,
  authHeader: string | null | undefined,
): Promise<AdminAuthSuccess | AdminAuthFailure> {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, body: { error: 'Missing or invalid authorization header' } };
  }
  const token = authHeader.slice(7);
  // Admin tools are never open to a connected app (an AI assistant signed in
  // through OAuth), even on an admin's account. See ./connected-app.ts.
  if (connectedAppClientId(authHeader)) {
    return { ok: false, status: 403, body: { error: 'Apps connected to a Bounty account can’t use admin tools.', code: CONNECTED_APP_ERROR_CODE } };
  }
  const {
    data: { user },
    error: authError,
  } = (await supabase.auth.getUser(token)) as { data: { user: any }; error: unknown };
  const claims = decodeJwtClaims(token);
  if (authError || !user || !claims) {
    return { ok: false, status: 401, body: { error: 'Invalid or expired token' } };
  }

  let requireAal2: boolean;
  try {
    requireAal2 = await readRequireAal2(supabase);
  } catch (e) {
    console.error('[admin-auth] could not read admin_security_config:', e);
    return {
      ok: false,
      status: 503,
      body: { error: "Couldn't check admin security settings. Try again.", code: 'admin_settings_unavailable' },
    };
  }

  const verdict = evaluateAdmin({
    jwtClaims: claims,
    liveAppMetadata: user.app_metadata,
    bannedUntil: user.banned_until,
    deletedAt: user.deleted_at,
    requireAal2,
  });
  if (verdict === 'not_admin') {
    return { ok: false, status: 403, body: { error: 'Forbidden: admin access required' } };
  }
  if (verdict === 'mfa_required') {
    return {
      ok: false,
      status: 403,
      body: { error: 'Sign in with your authenticator code to use admin tools.', code: 'mfa_required' },
    };
  }
  return { ok: true, user, claims };
}
