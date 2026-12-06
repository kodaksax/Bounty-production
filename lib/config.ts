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
const supabaseAnon = resolveSupabaseValue(
  [
    ['EXPO_PUBLIC', process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY],
    ['FALLBACK', process.env.SUPABASE_ANON_KEY],
    ['EXTRA', fromExtra('EXPO_PUBLIC_SUPABASE_ANON_KEY')],
  ],
  v => !/\s/.test(v),
  'anonKey'
);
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
  /** Whether the anon key was resolved (never logs the key itself). */
  supabaseAnonResolved: !!supabaseAnon.value,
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
