/**
 * Fetches and caches the remote app-version policy (public.app_version_policy).
 *
 * The fetch is a plain PostgREST GET with the anon key rather than the shared
 * supabase-js client, so it does not wait on auth-session restore or token
 * refresh and behaves the same signed in or out. The table is readable by
 * anon and authenticated (see the migration), and nothing else.
 *
 * Cache: the last successful response, raw, in AsyncStorage. It is
 * re-validated on read (a corrupt cache is ignored, never trusted) and expires
 * after CACHE_MAX_AGE_MS so a device that can't reach Supabase for a long time
 * falls back to allowing access instead of being held by an old decision.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { config } from '../config';
import { checkEnvironmentIntegrity } from '../config/env-guard';

export const POLICY_FETCH_TIMEOUT_MS = 8000;
export const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const POLICY_COLUMNS = [
  'ios_minimum_version',
  'ios_latest_version',
  'ios_minimum_build',
  'android_minimum_version',
  'android_latest_version',
  'android_minimum_build',
  'force_update_enabled',
  'update_message',
  'updated_at',
].join(',');

function projectRef(): string {
  try {
    return new URL(config.supabase.url).hostname.split('.')[0] || 'default';
  } catch {
    return 'default';
  }
}

// Scoped to the Supabase project so a staging policy is never applied to a
// production bundle on the same device (or the reverse).
const cacheKey = () => `bounty.appVersionPolicy.v1.${projectRef()}`;
const lastBlockedKey = () => `bounty.appVersionGate.lastBlocked.v1.${projectRef()}`;

export class PolicyFetchError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'PolicyFetchError';
  }
}

/**
 * The policy row as returned by PostgREST, or null when the table has no row
 * (an explicit "no policy": nothing is enforced). Rejects with a
 * PolicyFetchError on any transport, HTTP, or shape failure.
 */
export async function fetchRemotePolicy(
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<unknown | null> {
  const { timeoutMs = POLICY_FETCH_TIMEOUT_MS, fetchImpl = fetch } = options;
  const url = config.supabase.url;
  const anonKey = config.supabase.anonKey;
  if (!url || !anonKey) throw new PolicyFetchError('not_configured');
  // Same guard the Supabase client uses: never read a policy from a project
  // this build channel isn't meant to talk to.
  if (!checkEnvironmentIntegrity(url).ok) throw new PolicyFetchError('environment_mismatch');

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => controller?.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchImpl(
        `${url.replace(/\/+$/, '')}/rest/v1/app_version_policy?id=eq.1&select=${POLICY_COLUMNS}`,
        {
          method: 'GET',
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${anonKey}`,
            Accept: 'application/json',
          },
          signal: controller?.signal,
        }
      );
    } catch (e) {
      const aborted = (e as { name?: string })?.name === 'AbortError';
      throw new PolicyFetchError(aborted ? 'timeout' : 'network_error');
    }
    if (!response.ok) throw new PolicyFetchError(`http_${response.status}`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new PolicyFetchError('invalid_json');
    }
    if (!Array.isArray(body)) throw new PolicyFetchError('unexpected_shape');
    return body.length > 0 ? body[0] : null;
  } finally {
    clearTimeout(timer);
  }
}

export interface CachedPolicy {
  /** The raw row (null = "no policy row"). Normalized again by the reader. */
  raw: unknown | null;
  fetchedAt: number;
}

export async function readCachedPolicy(now: number = Date.now()): Promise<CachedPolicy | null> {
  try {
    const stored = await AsyncStorage.getItem(cacheKey());
    if (!stored) return null;
    const parsed = JSON.parse(stored) as Partial<CachedPolicy>;
    if (!parsed || typeof parsed.fetchedAt !== 'number' || !('raw' in parsed)) return null;
    if (now - parsed.fetchedAt > CACHE_MAX_AGE_MS || parsed.fetchedAt > now + 60_000) return null;
    return { raw: parsed.raw ?? null, fetchedAt: parsed.fetchedAt };
  } catch {
    return null;
  }
}

export async function writeCachedPolicy(raw: unknown | null, now: number = Date.now()): Promise<void> {
  try {
    await AsyncStorage.setItem(cacheKey(), JSON.stringify({ raw, fetchedAt: now }));
  } catch {
    // Cache is an optimization; losing it only means the next cold start waits on the network.
  }
}

/** The binary that was last shown the update screen; used to report APP_UPDATE_GATE_CLEARED. */
export interface LastBlocked {
  version: string | null;
  build: string | null;
  minimumVersion: string | null;
  at: number;
}

export async function readLastBlocked(): Promise<LastBlocked | null> {
  try {
    const stored = await AsyncStorage.getItem(lastBlockedKey());
    if (!stored) return null;
    const parsed = JSON.parse(stored) as LastBlocked;
    return parsed && typeof parsed.at === 'number' ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeLastBlocked(value: LastBlocked | null): Promise<void> {
  try {
    if (value) await AsyncStorage.setItem(lastBlockedKey(), JSON.stringify(value));
    else await AsyncStorage.removeItem(lastBlockedKey());
  } catch {
    // Analytics bookkeeping only.
  }
}
