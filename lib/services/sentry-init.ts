// lib/services/sentry-init.ts - Sentry initialization for error tracking
import type { Integration } from '@sentry/types';
import * as Application from 'expo-application';
import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import { isSentryInitSafe } from '../utils/sentry-gate';
import { resolveReportedEnvironment } from './sentry-environment';

// Sentry configuration
const SENTRY_DSN = process.env.EXPO_PUBLIC_SENTRY_DSN;
const ENVIRONMENT = process.env.NODE_ENV || 'development';
// The environment events are filed under: from the backend this build talks
// to and its update channel, not only what the build profile declared, which
// filed preview and emulator builds under production (#1179). Gating below
// still uses NODE_ENV.
function reportedEnvironment(): string {
  let channel: string | null = null;
  try {
    channel = Updates.channel ?? null;
  } catch {
    channel = null;
  }
  return resolveReportedEnvironment({
    nodeEnv: ENVIRONMENT,
    declared: process.env.EXPO_PUBLIC_ENVIRONMENT,
    supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL,
    channel,
  });
}

/** Header names are case-insensitive; strip every spelling of the credential headers. */
function withoutCredentialHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (/^(authorization|apikey|cookie|x-api-key)$/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Returns true when the native Sentry SDK should be enabled.
 * Only relevant when isSentryInitSafe() is true.
 */
function shouldEnableNative(): boolean {
  // Always returns true here since isSentryInitSafe() already gates iOS 26+.
  return true;
}

/**
 * Initialize Sentry for error tracking
 */
export function initializeSentry() {
  // Lazy-require Sentry to avoid importing native module at module-evaluation time
  // (prevents crashes in Expo Go or non-native runtimes).
  let Sentry: any = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    Sentry = require('@sentry/react-native');
  } catch {
    // Sentry not available in this runtime
    return;
  }

  // Skip Sentry.init() entirely on iOS 26+ to prevent EXC_BAD_ACCESS crash in
  // SentrySDKInternal startWithOptions: (confirmed crash on iPhone OS 26.3 with
  // @sentry/react-native ~7.11.0). enableNative:false is NOT sufficient — the
  // native initNativeSdk TurboModule call still occurs and segfaults.
  if (!isSentryInitSafe()) {
    return;
  }

  try {
    // Avoid double-initialization: if a Sentry client already exists, skip init.
    const hub = (Sentry as any).getCurrentHub && (Sentry as any).getCurrentHub();
    if (hub && hub.getClient && hub.getClient()) {
      return;
    }
  } catch {
    // ignore guard failures
  }
  // Only initialize if DSN is provided and not in development
  if (!SENTRY_DSN || SENTRY_DSN === 'YOUR_SENTRY_DSN') {
    return;
  }

  try {
    // Defensive detection for tracing integrations across SDK versions.
    // v7->v8 renamed/changed tracing exports (class vs factory). Try common names
    // and handle both constructor (new ...) and factory (fn(...) -> Integration).
    const integrationCandidates = [
      (Sentry as any).reactNativeTracingIntegration,
      (Sentry as any).reactNativeTracing,
      (Sentry as any).ReactNativeTracing,
      (Sentry as any).ReactNativeTracingIntegration,
    ];

    const tracingOptions = {
      routingInstrumentation: undefined,
      tracingOrigins: ['localhost', /^\//],
    };

    let integrations: Integration[] | undefined;

    for (const candidate of integrationCandidates) {
      if (!candidate) continue;
      try {
        // If candidate is a function that returns an integration (factory)
        if (typeof candidate === 'function') {
          // Try as factory first
          const maybe = candidate(tracingOptions);
          if (maybe && typeof maybe === 'object') {
            integrations = [maybe as Integration];
            break;
          }

          // Try as constructor with `new`
          try {
            const inst = new (candidate as any)(tracingOptions);
            if (inst) {
              integrations = [inst as Integration];
              break;
            }
          } catch {
            // ignore constructor error and continue
          }
        }
      } catch {
        // ignore and try next candidate
      }
    }

    Sentry.init({
      dsn: SENTRY_DSN,
      environment: reportedEnvironment(),
      // Enable tracing
      tracesSampleRate: ENVIRONMENT === 'production' ? 0.2 : 1.0,
      // Set release version
      release: Constants.expoConfig?.version || '1.0.0',
      // dist should be the build number (e.g. "30"), not the EAS project ID.
      // Application.nativeBuildVersion reads CFBundleVersion (iOS) / versionCode (Android)
      // directly from the native binary, so it works correctly with EAS remote versioning.
      dist: Application.nativeBuildVersion ?? undefined,
      // Enable automatic session tracking
      enableAutoSessionTracking: true,
      // Sessions close after app is 10 seconds in the background
      sessionTrackingIntervalMillis: 10000,
      // Guard against native SDK crash on iOS 26+ (SentrySDKInternal SIGSEGV).
      // enableNative: false keeps JS-layer reporting while skipping the Cocoa
      // SDK initialisation that crashes on iOS 26 in @sentry/react-native 7.x.
      enableNative: shouldEnableNative(),
      // Enable automatic breadcrumbs
      enableAutoPerformanceTracing: true,
      // Debug mode in development
      debug: ENVIRONMENT === 'development',
      // Before send hook to sanitize data
      beforeSend(event: any, hint: any) {
        // Don't send events in development unless explicitly enabled
        if (ENVIRONMENT === 'development' && !process.env.EXPO_PUBLIC_SENTRY_DEBUG) {
          return null;
        }

        // Remove sensitive data from breadcrumbs
        if (event.breadcrumbs) {
          event.breadcrumbs = event.breadcrumbs.map((breadcrumb: any) => {
            // Remove Authorization headers
            if (breadcrumb.data?.headers) {
              breadcrumb.data.headers = withoutCredentialHeaders(breadcrumb.data.headers);
            }
            return breadcrumb;
          });
        }

        // Remove sensitive data from request
        if (event.request?.headers) {
          event.request.headers = withoutCredentialHeaders(event.request.headers);
        }

        return event;
      },
      // Integrations (tracing integration may be undefined on older/newer SDKs)
      integrations,
    });

    // Tag every event with the EAS Update identity of the JS actually
    // running, not just the native build version set via `release`/`dist`
    // above. Native version alone can't tell us which OTA update a crash or
    // error came from — see docs/deployment/EAS_UPDATE_POLICY.md ("rollback
    // → determine which users received it"). All three are null when
    // running the embedded (non-OTA) build, in Expo Go, or in a dev client.
    try {
      Sentry.setTags({
        eas_update_id: Updates.updateId ?? 'embedded',
        eas_update_channel: Updates.channel ?? 'none',
        eas_runtime_version: Updates.runtimeVersion ?? 'unknown',
        eas_is_embedded_launch: Updates.isEmbeddedLaunch,
      });
    } catch {
      // Tagging is best-effort — never block init on it.
    }

  } catch (error) {
    console.error('[Sentry] Failed to initialize:', error);
  }
}

/**
 * Safe getter for the Sentry SDK. Returns `null` if the package isn't available.
 */
export function getSentrySafe() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    return require('@sentry/react-native');
  } catch {
    return null;
  }
}

export { getSentrySafe as getSentry };

