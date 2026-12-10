/**
 * Admin console MFA preflight (SEC-05).
 *
 * When the server flag admin_security_config.require_aal2 is ON, public.is_admin()
 * is false for an admin session that has not completed an MFA challenge. Every
 * admin read then returns nothing or 42501, which looks like a broken console.
 * public.admin_assert_role() says why: it raises 42501 with HINT 'mfa_required'
 * for a caller who IS an admin and only lacks aal2 (and the plain 42501, with no
 * hint, for everyone else, so a non-admin learns nothing).
 *
 * The admin layout asks once, and shows a plain explanation instead of a console
 * full of empty screens. This is a courtesy to the admin, not a security
 * boundary: the server refuses regardless of what this returns, so any failure
 * to ask (offline, timeout) never blocks the console.
 */
import { useCallback, useEffect, useState } from 'react';

import { supabase } from '../supabase';

/** How long the console waits for the answer before opening anyway. */
export const ADMIN_MFA_PREFLIGHT_TIMEOUT_MS = 5000;

export type AdminMfaStatus = 'idle' | 'checking' | 'ok' | 'mfa_required' | 'unknown';

/** What the admin_assert_role() call told us. */
export function interpretAdminPreflight(error: { code?: string; hint?: string | null } | null | undefined): Exclude<AdminMfaStatus, 'idle' | 'checking'> {
  if (!error) return 'ok';
  if (error.code === '42501' && error.hint === 'mfa_required') return 'mfa_required';
  return 'unknown';
}

export interface AdminMfaPreflight {
  status: AdminMfaStatus;
  /** Whether the account already has a verified authenticator; null until known. */
  hasVerifiedFactor: boolean | null;
  recheck: () => void;
}

export function useAdminMfaPreflight(enabled: boolean): AdminMfaPreflight {
  const [status, setStatus] = useState<AdminMfaStatus>('idle');
  const [hasVerifiedFactor, setHasVerifiedFactor] = useState<boolean | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setStatus('idle');
      return;
    }
    let cancelled = false;
    setStatus('checking');
    // A hung request must not hold the console shut: the server is the boundary.
    const timer = setTimeout(() => {
      if (!cancelled) setStatus((s) => (s === 'checking' ? 'unknown' : s));
    }, ADMIN_MFA_PREFLIGHT_TIMEOUT_MS);
    (async () => {
      try {
        const { error } = await supabase.rpc('admin_assert_role');
        const next = interpretAdminPreflight(error as { code?: string; hint?: string | null } | null);
        if (cancelled) return;
        if (next === 'mfa_required') {
          try {
            const { data } = await supabase.auth.mfa.listFactors();
            if (!cancelled) setHasVerifiedFactor(!!data?.all?.some((f: { status?: string }) => f.status === 'verified'));
          } catch {
            if (!cancelled) setHasVerifiedFactor(null);
          }
        }
        if (!cancelled) setStatus(next);
      } catch {
        if (!cancelled) setStatus('unknown');
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, nonce]);

  const recheck = useCallback(() => setNonce((n) => n + 1), []);
  return { status, hasVerifiedFactor, recheck };
}
