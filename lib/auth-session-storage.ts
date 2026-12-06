/**
 * Authentication Session Storage
 *
 * Storage adapter for Supabase that always persists the session to secure
 * storage, so a signed-in user stays recognized across app restarts, force
 * closes, device reboots, and any length of time away — the only way to be
 * signed out is an explicit Sign Out (see lib/services/logout-service.ts).
 *
 * There used to be a "Remember Me" checkbox that gated this behavior
 * (persist to SecureStore vs. an in-memory-only cache that died with the JS
 * process). That preference has been removed — persistence is no longer
 * optional. See docs/authentication/REMEMBER_ME_*.md for historical context
 * on the feature this replaced.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

// LEGACY storage key used by Supabase for session data when no storageKey option
// is passed.  In this app we now pass a project-scoped storageKey to createClient
// so each environment uses its own slot (see lib/supabase.ts).  This constant is
// kept for the clearAllSessionData() legacy-cleanup path so that stale data under
// the OLD shared key is also wiped on sign-out.
// Reference: https://github.com/supabase/gotrue-js/blob/master/src/lib/constants.ts
const SUPABASE_SESSION_KEY = 'supabase.auth.token';

// SecureStore options for iOS
const SECURE_OPTS: SecureStore.SecureStoreOptions | undefined =
  Platform.OS === 'ios' ? { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK } : undefined;

// expo-secure-store has no web implementation (its web module is a stub with
// no native bridge methods at all — calling any of its functions there throws
// "X is not a function"). On web we persist to AsyncStorage instead, which
// wraps window.localStorage there. This also fixes session persistence on
// web: previously every setItem() there failed and silently fell back to the
// in-memory-only cache, so a signed-in web session was lost on every reload.
const isWeb = Platform.OS === 'web';

// Chunking configuration for large session objects
const CHUNK_SIZE = 1900;
const CHUNK_META_SUFFIX = '__chunkCount';

// Hard ceiling for any single native SecureStore/Keychain call. On some
// production (release) builds the underlying iOS Keychain / Android KeyStore
// operation can block indefinitely — e.g. when the keychain-access-group
// entitlement differs from the development provisioning profile, or when the
// KeyStore is under contention. Because Supabase's `_saveSession()` awaits our
// `setItem()` *inside gotrue's auth lock*, a single hung write would stall
// `signInWithPassword()` forever (surfacing to the user as the 15s
// "Sign-in is taking longer than expected." timeout). Racing every native call
// against this ceiling guarantees the auth flow can never hang on storage.
const SECURE_STORE_OP_TIMEOUT_MS = 4000;

/**
 * Race a single SecureStore operation against a hard timeout so a hung native
 * keychain call can never block the auth flow. On timeout the provided fallback
 * value is returned and a diagnostic is logged (best-effort Sentry breadcrumb).
 */
async function withSecureStoreTimeout<T>(
  op: () => Promise<T>,
  opName: string,
  fallback: T
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<T>([
      op(),
      new Promise<T>(resolve => {
        timer = setTimeout(() => {
          console.error(
            `[AuthSessionStorage] SecureStore ${opName} exceeded ${SECURE_STORE_OP_TIMEOUT_MS}ms — ` +
              `returning fallback to avoid blocking authentication`
          );
          try {
            // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
            const Sentry = require('@sentry/react-native');
            if (Sentry && typeof Sentry.captureMessage === 'function') {
              Sentry.addBreadcrumb?.({
                category: 'auth',
                level: 'error',
                message: `SecureStore ${opName} timed out`,
                data: { platform: Platform.OS, timeoutMs: SECURE_STORE_OP_TIMEOUT_MS },
              });
              Sentry.captureMessage(`[auth-storage] SecureStore ${opName} timed out`, 'error');
            }
          } catch {
            // Sentry unavailable (e.g. Expo Go) — ignore.
          }
          resolve(fallback);
        }, SECURE_STORE_OP_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Read-through in-memory cache so repeated getItem calls within the same app
// session don't re-hit SecureStore on every access. Purely a performance
// optimization now — unlike the old remember-me design, this is never the
// only place a session lives; SecureStore is always the source of truth.
const inMemorySessionCache: Map<string, string> = new Map();

/**
 * Helper to delete a single session key and any associated chunks from SecureStore.
 * Handles both plain values and the __chunked__ format written by the storage adapter.
 */
async function _deleteSessionKey(key: string): Promise<void> {
  if (isWeb) {
    try {
      await AsyncStorage.removeItem(key);
    } catch {
      // Ignore — key may not exist
    }
    return;
  }
  try {
    const val = await SecureStore.getItemAsync(key);
    if (val === '__chunked__') {
      const countStr = await SecureStore.getItemAsync(key + CHUNK_META_SUFFIX);
      const count = parseInt(countStr || '0', 10);
      for (let i = 0; i < count; i++) {
        await SecureStore.deleteItemAsync(`${key}__${i}`);
      }
      await SecureStore.deleteItemAsync(key + CHUNK_META_SUFFIX);
    }
    await SecureStore.deleteItemAsync(key);
  } catch {
    // Ignore — key may not exist
  }
}

/**
 * Clear all session data from secure storage and in-memory cache.
 * Called during sign out to ensure no session data remains.
 */
export async function clearAllSessionData(projectStorageKey?: string): Promise<void> {
  try {
    inMemorySessionCache.clear();

    // Delete the legacy shared key (pre-project-scoped builds) and the
    // project-scoped key (current builds) so all environments are wiped.
    await _deleteSessionKey(SUPABASE_SESSION_KEY);
    if (projectStorageKey && projectStorageKey !== SUPABASE_SESSION_KEY) {
      await _deleteSessionKey(projectStorageKey);
    }

    console.log('[AuthSessionStorage] All session data cleared from secure storage and memory');
  } catch (e) {
    console.error('[AuthSessionStorage] Error clearing session data:', e);
  }
}

// ---------------------------------------------------------------------------
// Consecutive startup-timeout counter
// ---------------------------------------------------------------------------
//
// Session purging on a single timeout is aggressive — a user on a genuinely
// slow connection will lose their session on a transient stall. Tracking
// consecutive startup timeouts lets us apply a grace threshold (default: 2)
// so one bad launch doesn't force a re-login, but a repeating failure loop
// (the production bug) still gets cleaned up.
//
// AsyncStorage is used (not SecureStore) because the counter is non-sensitive
// and must be readable even when SecureStore is unavailable or locked.

const STARTUP_TIMEOUT_COUNT_KEY = 'auth.startup_timeout_count';

/**
 * Increments the consecutive startup-timeout counter.
 * @returns The new count after incrementing.
 */
export async function incrementStartupTimeoutCount(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem(STARTUP_TIMEOUT_COUNT_KEY);
    const next = (parseInt(raw ?? '0', 10) || 0) + 1;
    await AsyncStorage.setItem(STARTUP_TIMEOUT_COUNT_KEY, String(next));
    return next;
  } catch {
    // Storage failures must never affect the auth flow.
    return 1;
  }
}

/**
 * Resets the consecutive startup-timeout counter to zero.
 * Call this whenever a startup session restore succeeds or the user is
 * already known to be signed out (so the counter only reflects genuine
 * stalls, not normal signed-out launches).
 */
export async function resetStartupTimeoutCount(): Promise<void> {
  try {
    await AsyncStorage.removeItem(STARTUP_TIMEOUT_COUNT_KEY);
  } catch {
    // Best-effort only.
  }
}

/**
 * Returns the current consecutive startup-timeout count without modifying it.
 */
export async function getStartupTimeoutCount(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem(STARTUP_TIMEOUT_COUNT_KEY);
    return parseInt(raw ?? '0', 10) || 0;
  } catch {
    return 0;
  }
}

/**
 * Reads the raw stored string for `key`, transparently reassembling the
 * `__chunked__` format. Shared by the Supabase storage adapter's getItem and
 * by readPersistedSession() so both see identical bytes.
 */
async function readRawItem(key: string): Promise<string | null> {
  const cached = inMemorySessionCache.get(key);
  if (cached) return cached;

  if (isWeb) {
    // Static rendering (app.json web.output) runs this in Node, where there is no
    // localStorage and nobody is signed in; the browser reads it on load.
    if (typeof window === 'undefined') return null;
    try {
      const val = await AsyncStorage.getItem(key);
      if (val) inMemorySessionCache.set(key, val);
      return val;
    } catch (e) {
      console.error('[AuthSessionStorage] AsyncStorage getItem failed:', e);
      return null;
    }
  }

  const val = await withSecureStoreTimeout(
    () => SecureStore.getItemAsync(key),
    `getItemAsync(${key})`,
    null
  );

  if (val === '__chunked__') {
    const countStr = await withSecureStoreTimeout(
      () => SecureStore.getItemAsync(key + CHUNK_META_SUFFIX),
      `getItemAsync(${key}${CHUNK_META_SUFFIX})`,
      null
    );
    const count = parseInt(countStr || '0', 10);
    if (!Number.isFinite(count) || count <= 0) return null;
    let out = '';
    for (let i = 0; i < count; i++) {
      const readPart = () =>
        withSecureStoreTimeout(
          () => SecureStore.getItemAsync(`${key}__${i}`),
          `getItemAsync(${key}__${i})`,
          null
        );
      // One more try: a slow keychain read right after unlock is the usual cause.
      const part = (await readPart()) ?? (await readPart());
      if (part == null) {
        // A missing or timed-out part must not be handed on as a shorter
        // string: gotrue reads truncated JSON as an invalid session and
        // deletes the stored one, signing the person out because a read was
        // slow. "Couldn't read it now" is no session for this read; the
        // stored session stays for the next one. Not cached.
        console.warn(`[AuthSessionStorage] session part ${i + 1}/${count} unreadable; treating as no session for now`);
        return null;
      }
      out += part;
    }
    if (out) inMemorySessionCache.set(key, out);
    return out;
  }

  if (val) inMemorySessionCache.set(key, val);
  return val;
}

/**
 * Reads the persisted Supabase session straight from secure storage, bypassing
 * the gotrue client entirely.
 *
 * Used as a startup fallback when `supabase.auth.getSession()` stalls (offline
 * cold start, unreachable backend): the session bytes are on-device and valid,
 * so the user must not be bounced to the login screen just because the network
 * round-trip could not complete. Returns null for missing or malformed data —
 * never throws.
 */
export async function readPersistedSession(key: string): Promise<{
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  user?: { id?: string; email?: string };
} | null> {
  try {
    const raw = await readRawItem(key);
    if (!raw) return null;

    const parsed = JSON.parse(raw);
    // gotrue v2 stores the session object directly; older builds wrapped it
    // as { currentSession, expiresAt }.
    const session = parsed?.currentSession ?? parsed;
    if (!session || typeof session !== 'object') return null;
    if (!session.access_token || !session.user?.id) return null;
    return session;
  } catch {
    return null;
  }
}

/**
 * Storage adapter for Supabase — always persists to secure storage.
 *
 * KEY BEHAVIOR:
 * - getItem: Reads from the in-memory cache first (performance), falling
 *   back to secure storage. Returns null only if no session was ever
 *   written (e.g. the user has never signed in, or explicitly signed out).
 * - setItem: Persists to secure storage (survives restarts, force-close,
 *   device reboot) and updates the in-memory cache.
 * - removeItem: Clears both secure storage and the in-memory cache — used
 *   by sign-out to make the loss of session permanent and immediate.
 */
export const createAuthSessionStorageAdapter = () => {
  console.log('[AuthSessionStorage] createAuthSessionStorageAdapter called');
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const Sentry = require('@sentry/react-native');
    if (Sentry && typeof Sentry.addBreadcrumb === 'function') {
      Sentry.addBreadcrumb({
        category: 'auth',
        message: 'createAuthSessionStorageAdapter called',
        level: 'info',
        data: { platform: Platform.OS },
      });
    }
  } catch (e) {
    // Sentry not available in this runtime (e.g., Expo Go) - ignore
  }

  return {
    getItem: async (key: string): Promise<string | null> => {
      try {
        // Reads the in-memory cache first (performance), then secure storage
        // bounded by withSecureStoreTimeout so a hung keychain read can never
        // block session restoration / auth.
        return await readRawItem(key);
      } catch (e) {
        console.error('[AuthSessionStorage] Error getting item:', e);
        // On error, return null to force re-authentication
        return null;
      }
    },

    setItem: async (key: string, value: string): Promise<void> => {
      if (typeof value !== 'string') value = String(value);

      // Update the in-memory cache FIRST so the freshly-issued session is
      // immediately usable for the remainder of this app run, independent of
      // whether the native keychain write succeeds. This is what allows
      // sign-in to complete even if secure storage is slow or unavailable.
      inMemorySessionCache.set(key, value);

      if (isWeb) {
        // expo-secure-store has no web implementation — persist to
        // AsyncStorage (window.localStorage under the hood) instead so a
        // web session actually survives a page reload.
        try {
          await AsyncStorage.setItem(key, value);
        } catch (storageError) {
          console.error(
            '[AuthSessionStorage] AsyncStorage write failed (session kept in memory for this run):',
            storageError
          );
        }
        return;
      }

      // Persist to secure storage best-effort. Every native call is bounded by
      // withSecureStoreTimeout, and we deliberately DO NOT rethrow: Supabase's
      // `_saveSession()` awaits this method inside gotrue's auth lock, so a
      // thrown/rejected persistence error would fail (or a hung call would
      // block) the entire sign-in. Persistence failures only affect survival
      // across a cold restart, which is logged/reported rather than fatal.
      try {
        if (value.length <= CHUNK_SIZE) {
          await withSecureStoreTimeout(
            () => SecureStore.setItemAsync(key, value, SECURE_OPTS),
            `setItemAsync(${key})`,
            undefined
          );

          // Clean up any old chunks from a previous larger session
          const prevCountStr = await withSecureStoreTimeout(
            () => SecureStore.getItemAsync(key + CHUNK_META_SUFFIX),
            `getItemAsync(${key}${CHUNK_META_SUFFIX})`,
            null
          );
          if (prevCountStr) {
            const prevCount = parseInt(prevCountStr, 10) || 0;
            for (let i = 0; i < prevCount; i++) {
              await withSecureStoreTimeout(
                () => SecureStore.deleteItemAsync(`${key}__${i}`),
                `deleteItemAsync(${key}__${i})`,
                undefined
              );
            }
            await withSecureStoreTimeout(
              () => SecureStore.deleteItemAsync(key + CHUNK_META_SUFFIX),
              `deleteItemAsync(${key}${CHUNK_META_SUFFIX})`,
              undefined
            );
          }
        } else {
          // Chunk the value
          const chunks = Math.ceil(value.length / CHUNK_SIZE);
          for (let i = 0; i < chunks; i++) {
            const part = value.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
            await withSecureStoreTimeout(
              () => SecureStore.setItemAsync(`${key}__${i}`, part, SECURE_OPTS),
              `setItemAsync(${key}__${i})`,
              undefined
            );
          }

          // Write marker and metadata
          await withSecureStoreTimeout(
            () => SecureStore.setItemAsync(key, '__chunked__', SECURE_OPTS),
            `setItemAsync(${key})`,
            undefined
          );
          await withSecureStoreTimeout(
            () => SecureStore.setItemAsync(key + CHUNK_META_SUFFIX, String(chunks), SECURE_OPTS),
            `setItemAsync(${key}${CHUNK_META_SUFFIX})`,
            undefined
          );
        }
      } catch (storageError) {
        // Non-fatal: the session lives in the in-memory cache for this run.
        console.error(
          '[AuthSessionStorage] Secure storage write failed (session kept in memory for this run):',
          storageError
        );
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
          const Sentry = require('@sentry/react-native');
          Sentry?.captureException?.(storageError);
        } catch {
          // ignore
        }
      }
    },

    removeItem: async (key: string): Promise<void> => {
      try {
        // Clear from in-memory cache
        inMemorySessionCache.delete(key);

        if (isWeb) {
          await AsyncStorage.removeItem(key);
          console.log('[AuthSessionStorage] Session removed from AsyncStorage and in-memory cache');
          return;
        }

        // Always remove from secure storage (if it exists). Bounded so a hung
        // keychain call during sign-out can never block the flow.
        const val = await withSecureStoreTimeout(
          () => SecureStore.getItemAsync(key),
          `getItemAsync(${key})`,
          null
        );
        if (val === '__chunked__') {
          const countStr = await withSecureStoreTimeout(
            () => SecureStore.getItemAsync(key + CHUNK_META_SUFFIX),
            `getItemAsync(${key}${CHUNK_META_SUFFIX})`,
            null
          );
          const count = parseInt(countStr || '0', 10);
          for (let i = 0; i < count; i++) {
            await withSecureStoreTimeout(
              () => SecureStore.deleteItemAsync(`${key}__${i}`),
              `deleteItemAsync(${key}__${i})`,
              undefined
            );
          }
          await withSecureStoreTimeout(
            () => SecureStore.deleteItemAsync(key + CHUNK_META_SUFFIX),
            `deleteItemAsync(${key}${CHUNK_META_SUFFIX})`,
            undefined
          );
          await withSecureStoreTimeout(
            () => SecureStore.deleteItemAsync(key),
            `deleteItemAsync(${key})`,
            undefined
          );
        } else if (val !== null) {
          await withSecureStoreTimeout(
            () => SecureStore.deleteItemAsync(key),
            `deleteItemAsync(${key})`,
            undefined
          );
        }

        console.log('[AuthSessionStorage] Session removed from secure storage and in-memory cache');
      } catch (e) {
        console.error('[AuthSessionStorage] Error removing item:', e);
        // Don't throw - best effort removal
      }
    },
  };
};
