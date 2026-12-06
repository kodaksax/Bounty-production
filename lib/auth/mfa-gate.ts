/**
 * Client-side two-factor gate.
 *
 * A session signed in with a password, a code, Google or Apple is at
 * assurance level aal1. When the account has a verified second factor, that
 * session must be stepped up to aal2 on /auth/mfa-challenge before the app is
 * shown. The assessment below mirrors auth-js's
 * `mfa.getAuthenticatorAssuranceLevel()` (the `aal` claim of the access token
 * against the user's verified factors) but reads the session it is given, so
 * it needs no network, no storage read and no auth lock, and can run inside an
 * onAuthStateChange callback.
 *
 * AuthProvider records the result for the current session here; the root gate
 * (app/index.tsx) and the session monitor (hooks/useSessionMonitor.ts) read it
 * to keep the user on the challenge screen.
 *
 * This is a client-side gate only. It keeps the app's own screens closed; it is
 * not an authorization boundary.
 */
import { useSyncExternalStore } from 'react';

import { ROUTES } from '../routes';

export type MfaAssessment = 'satisfied' | 'challenge_required' | 'indeterminate';

export type MfaSessionLike = {
  access_token?: unknown;
  user?: { id?: unknown; factors?: unknown } | null;
} | null | undefined;

export const MFA_CHALLENGE_ROUTE = ROUTES.AUTH.MFA_CHALLENGE;

function decodeBase64Url(segment: string): string {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  if (typeof atob === 'function') return atob(padded);
  // Node (tests, server render) without a global atob.
  const NodeBuffer = (globalThis as { Buffer?: { from(s: string, e: string): { toString(e: string): string } } }).Buffer;
  if (NodeBuffer) return NodeBuffer.from(padded, 'base64').toString('binary');
  throw new Error('No base64 decoder available');
}

/** The `aal` claim of a JWT, or undefined when the token can't be read. */
function assuranceLevelOf(accessToken: unknown): string | null | undefined {
  if (typeof accessToken !== 'string') return undefined;
  const parts = accessToken.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(decodeBase64Url(parts[1])) as { aal?: unknown };
    return typeof payload?.aal === 'string' ? payload.aal : null;
  } catch {
    return undefined;
  }
}

function hasVerifiedFactor(factors: unknown): boolean {
  return (
    Array.isArray(factors) &&
    factors.some(f => !!f && typeof f === 'object' && (f as { status?: unknown }).status === 'verified')
  );
}

/**
 * - satisfied: no verified factor, or the session is already aal2.
 * - challenge_required: verified factor and an aal1 session.
 * - indeterminate: verified factor but the token can't be read. Treat as
 *   failed: sign out rather than keep the session.
 */
export function assessSessionMfa(session: MfaSessionLike): MfaAssessment {
  if (!session || !session.user) return 'satisfied';
  if (!hasVerifiedFactor(session.user.factors)) return 'satisfied';
  const aal = assuranceLevelOf(session.access_token);
  if (aal === undefined) return 'indeterminate';
  return aal === 'aal2' ? 'satisfied' : 'challenge_required';
}

// ---------------------------------------------------------------------------
// Current-session state, written by AuthProvider.
// ---------------------------------------------------------------------------

let challengeRequiredForUserId: string | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach(listener => {
    try {
      listener();
    } catch {
      // a listener must not break the others
    }
  });
}

/** Records whether the current session must complete the challenge. */
export function setMfaChallengeRequired(userId: string | null): void {
  if (challengeRequiredForUserId === userId) return;
  challengeRequiredForUserId = userId;
  emit();
}

export function isMfaChallengeRequired(): boolean {
  return challengeRequiredForUserId !== null;
}

export function subscribeMfaGate(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True while the signed-in session still has to complete the challenge. */
export function useMfaChallengeRequired(): boolean {
  return useSyncExternalStore(subscribeMfaGate, isMfaChallengeRequired, isMfaChallengeRequired);
}
