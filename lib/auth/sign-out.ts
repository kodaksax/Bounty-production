/**
 * Signing out of this device, including when the auth server can't be
 * reached.
 *
 * `supabase.auth.signOut()` revokes the refresh token on the server first. If
 * that request fails (offline, timeout, 5xx), auth-js resolves `{ error }`
 * instead of throwing, keeps the session in storage and emits no SIGNED_OUT,
 * so the app would stay signed in. These helpers finish the job locally: the
 * stored session is deleted, then signOut() runs again; with nothing stored it
 * makes no network call and emits SIGNED_OUT, so every listener (AuthProvider
 * cleanup, analytics/Sentry reset) runs the same way as an online sign-out.
 *
 * The refresh token is then no longer on this device, but it was not revoked
 * on the server.
 */
import { clearAllSessionData } from '../auth-session-storage';
import { PROJECT_STORAGE_KEY, supabase } from '../supabase';
import { markIntentionalSignOut } from '../utils/session-handler';

type SignOutClient = {
  auth: { signOut: (options?: any) => Promise<{ error?: unknown } | unknown> };
};

const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Removes this device's session without contacting the server and emits
 * SIGNED_OUT. Never throws.
 */
export async function dropSessionOnThisDevice(client: SignOutClient = supabase): Promise<void> {
  await clearAllSessionData(PROJECT_STORAGE_KEY).catch(() => undefined);
  try {
    await client.auth.signOut({ scope: 'local' });
  } catch {
    // Nothing stored and nothing to revoke; storage is already cleared.
  }
}

export interface SignOutOnThisDeviceOptions {
  /** 'global' also revokes the account's other sessions (used for blocked accounts). */
  scope?: 'local' | 'global';
  timeoutMs?: number;
  client?: SignOutClient;
}

/**
 * Signs out of this device. The sign-out is marked intentional, so the
 * "Session expired" prompt does not appear. Resolves `serverConfirmed: false`
 * when the server could not be reached and the session was only removed
 * locally. Never throws.
 */
export async function signOutOnThisDevice(
  options: SignOutOnThisDeviceOptions = {}
): Promise<{ serverConfirmed: boolean }> {
  const { scope = 'local', timeoutMs = DEFAULT_TIMEOUT_MS, client = supabase } = options;

  try {
    markIntentionalSignOut();
  } catch {
    // flag is advisory
  }

  let failure: unknown = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      client.auth.signOut({ scope }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Sign-out timed out')), timeoutMs);
      }),
    ]);
    failure = (result as { error?: unknown } | null | undefined)?.error ?? null;
  } catch (error) {
    failure = error ?? new Error('Sign-out failed');
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!failure) return { serverConfirmed: true };

  await dropSessionOnThisDevice(client);
  return { serverConfirmed: false };
}
