/**
 * Frontend configuration wrapper
 * Centralizes access to EXPO_PUBLIC_* env vars for the app runtime.
 *
 * Resolution order (each key):
 *   1. EXPO_PUBLIC_<KEY>  — preferred; baked into the bundle by Expo/EAS Metro inlining.
 *   2. <KEY>              — bare fallback for local dev or server-side usage.
 *   3. Constants.expoConfig.extra[EXPO_PUBLIC_<KEY>] — set by app.config.js extra{} block;
 *      used when Metro env inlining doesn't propagate (e.g. dynamic dotenv in app.config.js).
 */
import Constants from 'expo-constants';

function sanitizeEnv(value?: string | null): string | undefined {
  if (value === undefined || value === null) return undefined;
  let v = String(value).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  // An unresolved placeholder such as "${STAGING_SUPABASE_URL}" (eas.json env
  // naming a variable no EAS environment defines) is not a value.
  if (/^\$\{?[A-Z0-9_]+\}?$/i.test(v)) return undefined;
  return v === '' ? undefined : v;
}

const HTTP_URL = /^https?:\/\/[^\s/]+/i;

type FallbackSource = 'EXPO_PUBLIC' | 'FALLBACK' | 'EXTRA' | null;

/** Read a key from Constants.expoConfig.extra (set by app.config.js). */
function fromExtra(key: string): string | undefined {
  try {
    const extra = Constants.expoConfig?.extra as Record<string, unknown> | undefined;
    return sanitizeEnv(extra?.[key] as string | undefined);
  } catch {
    return undefined;
  }
}

function resolveWithFallback(
  primaryKey: string,
  fallbackKey: string
): { value: string; source: FallbackSource } {
  const primary = sanitizeEnv(process.env[primaryKey]);
  if (primary) return { value: primary, source: 'EXPO_PUBLIC' };
  const fallback = sanitizeEnv(process.env[fallbackKey]);
  if (fallback) return { value: fallback, source: 'FALLBACK' };
  // Final fallback: app.config.js bakes values into Constants.expoConfig.extra
  // This is the reliable path when dotenv in app.config.js doesn't propagate to Metro.
  const extra = fromExtra(primaryKey);
  if (extra) return { value: extra, source: 'EXTRA' };
  return { value: '', source: null };
}

/**
 * Supabase URL / anon key resolution.
 *
 * These MUST be read with static `process.env.EXPO_PUBLIC_*` member access:
 * babel-preset-expo only inlines that exact form (production bundles) or routes
 * it through Expo's env module (development). The computed
 * `process.env[primaryKey]` used by resolveWithFallback is never inlined, so in
 * a `dev=false` bundle it is always undefined and the URL silently came from
 * whatever `Constants.expoConfig.extra` the manifest carried. A non-URL there
 * crashed createClient ("Invalid supabaseUrl: Must be a valid HTTP or HTTPS
 * URL") and left the app on the signed-out stub.
 *
 * Each candidate is checked; one that is not a usable value is skipped (and
 * recorded in configDiagnostics) so a bad source can't shadow a good one.
 */
const rejectedSupabaseSources: string[] = [];

function resolveSupabaseValue(
  candidates: Array<[Exclude<FallbackSource, null>, string | null | undefined]>,
  isValid: (v: string) => boolean,
  label: string
): { value: string; source: FallbackSource } {
  for (const [source, raw] of candidates) {
    const v = sanitizeEnv(raw);
    if (!v) continue;
    if (isValid(v)) return { value: v, source };
    rejectedSupabaseSources.push(`${label}:${source}`);
  }
  return { value: '', source: null };
}

const supabaseUrl = resolveSupabaseValue(
  [
    ['EXPO_PUBLIC', process.env.EXPO_PUBLIC_SUPABASE_URL],
    ['FALLBACK', process.env.SUPABASE_URL],
    ['EXTRA', fromExtra('EXPO_PUBLIC_SUPABASE_URL')],
  ],
  v => HTTP_URL.test(v),
  'url'
);
/**
 * Client API key. Supabase's publishable key (`sb_publishable_...`) is
 * preferred; the legacy JWT `anon` key is the fallback so a build whose
 * environment has not been given the publishable key yet keeps working.
 * Every publishable source is tried before any legacy one, so setting
 * EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY is enough to move a build over.
 * The legacy name stays readable until the anon key is retired.
 */
const supabaseAnon = resolveSupabaseValue(
  [
    ['EXPO_PUBLIC', process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY],
    ['FALLBACK', process.env.SUPABASE_PUBLISHABLE_KEY],
    ['EXTRA', fromExtra('EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY')],
    ['EXPO_PUBLIC', process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY],
    ['FALLBACK', process.env.SUPABASE_ANON_KEY],
    ['EXTRA', fromExtra('EXPO_PUBLIC_SUPABASE_ANON_KEY')],
  ],
  v => !/\s/.test(v),
  'anonKey'
);

/**
 * Reads the client API key at call time, publishable key first, legacy anon
 * key second. For modules that read the key per request rather than through
 * `config` (tests change process.env between cases). Same order and the same
 * placeholder rejection as `config.supabase.anonKey`.
 */
export function readSupabaseClientKey(): string {
  const usable = (v: string | null | undefined) => {
    const s = sanitizeEnv(v);
    return s && !/\s/.test(s) ? s : undefined;
  };
  return (
    usable(process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY) ||
    usable(process.env.SUPABASE_PUBLISHABLE_KEY) ||
    usable(fromExtra('EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY')) ||
    usable(process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY) ||
    usable(process.env.SUPABASE_ANON_KEY) ||
    usable(fromExtra('EXPO_PUBLIC_SUPABASE_ANON_KEY')) ||
    ''
  );
}

/** True for the legacy JWT `anon` / `service_role` keys (three dot-separated parts). */
export function isLegacySupabaseJwtKey(key: string | null | undefined): boolean {
  return typeof key === 'string' && key.startsWith('eyJ') && key.split('.').length === 3;
}

/** Which kind of client key this build resolved. Never the value. */
export type SupabaseKeyKind = 'publishable' | 'legacy_anon' | 'unknown' | null;

export function supabaseKeyKind(key: string | null | undefined): SupabaseKeyKind {
  if (!key) return null;
  if (key.startsWith('sb_publishable_')) return 'publishable';
  if (isLegacySupabaseJwtKey(key)) return 'legacy_anon';
  return 'unknown';
}

/**
 * Headers for a request that carries only the client API key (no signed-in
 * user). The key always goes on `apikey`. The legacy anon key is a JWT, so it
 * is also sent as the bearer token, as before. A publishable key is not a JWT
 * and must not be sent as a bearer token: anything that tries to verify it as
 * one rejects it.
 */
export function supabaseKeyOnlyHeaders(key: string | null | undefined): Record<string, string> {
  if (!key) return {};
  return isLegacySupabaseJwtKey(key)
    ? { apikey: key, Authorization: `Bearer ${key}` }
    : { apikey: key };
}
const apiBaseUrl    = resolveWithFallback('EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_API_BASE_URL');
const paymentArchitectureVersion = resolveWithFallback(
  'EXPO_PUBLIC_PAYMENT_ARCHITECTURE_VERSION',
  'PAYMENT_ARCHITECTURE_VERSION'
);
const walletBalanceSource = resolveWithFallback(
  'EXPO_PUBLIC_WALLET_BALANCE_SOURCE',
  'WALLET_BALANCE_SOURCE'
);

/**
 * Safe diagnostics — records only which source was used per key.
 * Never contains actual secret values; safe to log in dev builds.
 */
export const configDiagnostics = {
  supabaseUrlSource:    supabaseUrl.source,
  supabaseAnonSource:   supabaseAnon.source,
  apiBaseUrlSource:     apiBaseUrl.source,
  /** Truncated URL prefix (first 40 chars) — non-secret, useful for debugging wrong endpoint. */
  supabaseUrlPrefix:    supabaseUrl.value ? supabaseUrl.value.substring(0, 40) : '(not set)',
  /** Whether the client key was resolved (never logs the key itself). */
  supabaseAnonResolved: !!supabaseAnon.value,
  /** 'publishable' or 'legacy_anon': which kind of client key this build uses. */
  supabaseKeyKind:      supabaseKeyKind(supabaseAnon.value),
  /** Sources skipped because their value was unusable, e.g. "url:EXTRA". Names only. */
  supabaseRejectedSources: rejectedSupabaseSources,
  apiBaseUrlPrefix:     apiBaseUrl.value  ? apiBaseUrl.value.substring(0, 40)  : '(not set)',
};

// Dev-only safe diagnostic log — never runs in production builds.
if (typeof __DEV__ !== 'undefined' && __DEV__) {
  // eslint-disable-next-line no-console
  console.debug('[config] env diagnostics', configDiagnostics);
}

export const config = {
  supabase: {
    // Public env vars in Expo must be EXPO_PUBLIC_ prefixed. Fall back to SUPABASE_* if missing.
    url:     supabaseUrl.value,
    // The client API key: the publishable key when the build has one, the
    // legacy anon key otherwise (see supabaseAnon above). Name kept so the
    // call sites don't change; it is sent on the `apikey` header.
    anonKey: supabaseAnon.value,
  },

  api: {
    baseUrl: apiBaseUrl.value,
  },

  features: {
    // '2' opts newly-created bounties into the Stripe-native Phase 2 escrow
    // path (lib/services/bounty-payments-service.ts) instead of the legacy
    // custodial-wallet flow. Defaults to '1' (legacy) when unset so the
    // rollout is opt-in. Existing bounties are unaffected by this flag — they
    // always keep whatever version they were created with (read from the
    // bounty row itself; see lib/utils/payment-architecture.ts).
    paymentArchitectureVersion: paymentArchitectureVersion.value || '1',

    // Where the wallet reads the user's withdrawable balance from.
    //
    //   'ledger'  — legacy: GET /wallet/balance, backed by profiles.balance
    //   'connect' — live Stripe Connect account balance (GET /connect/balance)
    //
    // Defaults to 'ledger' so the switch is opt-in, and doubles as the
    // one-flag rollback if the live Stripe read misbehaves in production.
    // Under the Phase 2 architecture only 'connect' reports money the user can
    // actually withdraw, because v2 releases never credit profiles.balance —
    // see docs/payments/CONNECT_NATIVE_PAYOUT_ARCHITECTURE.md.
    walletBalanceSource:
      walletBalanceSource.value === 'connect' ? 'connect' : 'ledger',
  },
} as const;

export default config;
