const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { withAppBuildGradle } = require('@expo/config-plugins');
const withRemoveMediaPermissions = require('./plugins/withRemoveMediaPermissions');
const withNewArchAppDelegate = require('./plugins/withNewArchAppDelegate');
const withMaterialAppTheme = require('./plugins/withMaterialAppTheme');

// Environment resolution order:
// 1) APP_ENV (primary source of truth for this app)
// 2) EXPO_PUBLIC_ENVIRONMENT (fallback for older tooling / Expo configs)
// 3) 'development' (default when neither is set)
// If both APP_ENV and EXPO_PUBLIC_ENVIRONMENT are defined, APP_ENV takes precedence.
const APP_ENV = process.env.APP_ENV || process.env.EXPO_PUBLIC_ENVIRONMENT || 'development';

// Prevent accidentally bundling development config into production builds.
// If APP_ENV was not set by the EAS profile (e.g. fell through to 'development' default)
// while building for the store, abort immediately.
if (!process.env.APP_ENV && process.env.EAS_BUILD_PROFILE === 'production') {
  throw new Error(
    '[FATAL] APP_ENV is not set but EAS_BUILD_PROFILE is production. ' +
      'Ensure APP_ENV=production is defined in the eas.json production env block and EAS secrets are configured.'
  );
}

const envFile = path.resolve(process.cwd(), `.env.${APP_ENV}`);

// In EAS cloud builds, environment variables are already injected by EAS from
// the dashboard / secrets, so the local .env file must never clobber them.
// `EAS_BUILD` / `EAS_BUILD_PLATFORM` are used here as a heuristic for an
// EAS-managed build environment, primarily EAS cloud builds where env vars are
// injected by the build service.
const isEasBuild = !!(process.env.EAS_BUILD || process.env.EAS_BUILD_PLATFORM);

// Keys that Expo's own .env loader (@expo/env) copied from .env files into
// process.env before this file ran. It records them as a JSON array in
// __EXPO_ENV_LOADED. Every other key that is already set came from the real
// environment: the shell, an eas.json build-profile `env` block, or EAS
// server environment variables.
const expoDotenvKeys = (() => {
  try {
    const keys = JSON.parse(process.env.__EXPO_ENV_LOADED || '[]');
    return new Set(Array.isArray(keys) ? keys : []);
  } catch {
    return new Set();
  }
})();

if (fs.existsSync(envFile)) {
  // Locally, `.env.${APP_ENV}` wins over values Expo loaded from another .env
  // file (e.g. `.env` or `.env.development` when APP_ENV=staging), but never
  // over a value set in the real environment.
  //
  // Why not dotenv's override:true: a local `eas build` evaluates this config
  // with the build profile's `env` (and EAS server vars) in process.env but
  // sets no EAS_BUILD marker. Overriding everything let `.env.development`
  // replace the development profile's EXPO_PUBLIC_API_URL, so the local
  // fingerprint differed from the one EAS computed and the build failed in
  // "Configure expo-updates" with "Runtime version mismatch".
  const parsed = dotenv.parse(fs.readFileSync(envFile));
  for (const [key, value] of Object.entries(parsed)) {
    const alreadySet = Object.prototype.hasOwnProperty.call(process.env, key);
    if (!alreadySet || (!isEasBuild && expoDotenvKeys.has(key))) {
      process.env[key] = value;
    }
  }
} else if (!isEasBuild && fs.existsSync(path.resolve(process.cwd(), '.env'))) {
  // Skip the generic .env fallback entirely during EAS builds so no local file
  // can bleed into a cloud build.
  dotenv.config({ override: false, quiet: true });
}

// Guard against localhost URLs being baked into a production build.
if (APP_ENV === 'production') {
  const apiUrl = process.env.EXPO_PUBLIC_API_URL;
  if (apiUrl && (apiUrl.includes('localhost') || apiUrl.includes('127.0.0.1'))) {
    throw new Error(
      `[FATAL] Production build contains a localhost API URL: ${apiUrl}. Aborting to prevent shipping dev config.`
    );
  }
}

// Guard against the wrong Supabase project being baked into a bundle.
// Ref map is loaded from the single source of truth shared with lib/config/env-guard.ts.
// To add/change an environment, edit lib/config/supabase-refs.json only.
{
  const { byAppEnv: APP_ENV_TO_SUPABASE_REF } = require('./lib/config/supabase-refs.json');
  const expectedRef = APP_ENV_TO_SUPABASE_REF[APP_ENV];
  const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
  let actualRef;
  try {
    actualRef = supabaseUrl ? new URL(supabaseUrl).hostname.split('.')[0] : undefined;
  } catch {
    actualRef = undefined;
  }
  if (expectedRef && actualRef && actualRef !== expectedRef) {
    const message =
      `[env-guard] APP_ENV="${APP_ENV}" expects Supabase project "${expectedRef}" ` +
      `but EXPO_PUBLIC_SUPABASE_URL resolved to "${actualRef}". ` +
      `Check your .env.${APP_ENV} file and how this bundle is being built/updated.`;
    // A production bundle pointing at the wrong project is catastrophic
    // (real money/PII) — abort. Lower environments only warn so local
    // experiments aren't blocked.
    if (APP_ENV === 'production') {
      throw new Error(`[FATAL] ${message}`);
    } else {
      console.warn(`[build-time warning] ${message}`);
    }
  }
}

// Detect likely secret-like env keys and warn at build-time if any are present.
// We intentionally only check variable NAMES (not values) and ignore EXPO_PUBLIC_* keys.
{
  const secretNamePattern =
    /SECRET|SERVICE_ROLE|PRIVATE_KEY|SERVICE_KEY|SERVICE_ACCOUNT|_TOKEN|_PASSWORD/i;
  const unsafe = Object.keys(process.env).filter(
    k => secretNamePattern.test(k) && !k.startsWith('EXPO_PUBLIC_')
  );
  if (unsafe.length > 0) {
    // Short, non-sensitive warning: list variable NAMES only
    console.warn(
      `[build-time warning] Detected ${unsafe.length} environment variable(s) that look like secrets and may be embedded into the app: ${unsafe.join(
        ', '
      )}. Use EAS secrets or remove them from the build environment to avoid baking sensitive keys.`
    );
  }
}

// Guard against the Apple Pay JS-runtime merchant identifier drifting from the
// merchant ID actually baked into the iOS entitlements (see lib/config/apple-pay.json
// for the incident this is guarding against — a mismatch here causes Apple Pay to
// fail silently on-device, before any network call, with no error surfaced to JS).
const { merchantId: APPLE_PAY_MERCHANT_ID } = require('./lib/config/apple-pay.json');
{
  const overrideMerchantId = process.env.EXPO_PUBLIC_APPLE_PAY_MERCHANT_ID;
  if (overrideMerchantId && overrideMerchantId !== APPLE_PAY_MERCHANT_ID) {
    const message =
      `[apple-pay-guard] EXPO_PUBLIC_APPLE_PAY_MERCHANT_ID="${overrideMerchantId}" does not match ` +
      `the merchant ID entitled in app.json/lib/config/apple-pay.json ("${APPLE_PAY_MERCHANT_ID}"). ` +
      `The native app is only entitled for the latter, so Apple Pay will silently fail. ` +
      `Fix the EAS environment variable (or update lib/config/apple-pay.json + re-register the ` +
      `Merchant ID with Apple/Stripe if the override is actually the intended value).`;
    if (APP_ENV === 'production') {
      throw new Error(`[FATAL] ${message}`);
    } else {
      console.warn(`[build-time warning] ${message}`);
    }
  }
}

// Per-environment icon overrides.
// Save the corresponding PNG to assets/images/ before building.
const ENV_ICONS = {
  development: './assets/images/icon-dev.png',
  preview: './assets/images/icon-preview.png',
};

// App identity variant: which app this binary installs as. This is separate
// from APP_ENV, which picks the backend (.env file, Supabase project). A
// non-production variant gets its own name, deep-link scheme, icon and iOS
// bundle identifier, so it installs next to the App Store app instead of
// replacing it.
//
// Unset means production. `eas update` and the production build profile never
// set APP_VARIANT, so their resolved config (and therefore their fingerprint
// runtime version) is unchanged by this block.
//
// android.package is deliberately NOT suffixed: the Google Services plugin
// fails the build unless google-services.json has a client entry for the
// package, and that file only lists app.bountyfinder.BOUNTYExpo. Register the
// suffixed package in Firebase first if an Android side-by-side build is
// ever needed.
const APP_VARIANTS = {
  production: null,
  staging: {
    nameSuffix: ' (Staging)',
    schemeSuffix: '-staging',
    bundleIdSuffix: '.staging',
    icon: './assets/images/icon-dev.png',
  },
  development: {
    nameSuffix: ' (Dev)',
    schemeSuffix: '-dev',
    bundleIdSuffix: '.dev',
    icon: './assets/images/icon-dev.png',
  },
};
const APP_VARIANT = process.env.APP_VARIANT || 'production';
if (!Object.prototype.hasOwnProperty.call(APP_VARIANTS, APP_VARIANT)) {
  throw new Error(
    `[FATAL] Unknown APP_VARIANT "${APP_VARIANT}". Use one of: ${Object.keys(APP_VARIANTS).join(', ')}.`
  );
}
if (APP_VARIANT !== 'production' && process.env.EAS_BUILD_PROFILE === 'production') {
  throw new Error(
    `[FATAL] APP_VARIANT="${APP_VARIANT}" in a production build would ship a different bundle identifier. ` +
      'Unset APP_VARIANT for the production profile.'
  );
}
const appVariant = APP_VARIANTS[APP_VARIANT]; // null for production

// R8 keep rules appended to the generated android/app/proguard-rules.pro.
// Kept in a real .pro file (rather than inline in app.json) so the rules are
// reviewable and syntax-highlighted; see that file's header for why each block
// exists and the "prefer over-broad keeps" editing rule.
//
// NOTE: this string is part of the resolved Expo config, so editing the .pro
// file changes the fingerprint runtime version and therefore requires a new
// native build — it cannot ship as an OTA update.
const ANDROID_PROGUARD_RULES = fs.readFileSync(
  path.resolve(__dirname, 'lib/config/android-proguard-rules.pro'),
  'utf8'
);
// The variant icon wins so a staging build is recognisable whatever backend it
// points at. Undefined for production → app.json default.
const envIcon = (appVariant && appVariant.icon) || ENV_ICONS[APP_ENV];
const GOOGLE_IOS_URL_SCHEME_PREFIX = 'com.googleusercontent.apps.';

/**
 * Keeps app.json plugin declarations as the source of truth while rewriting the
 * Google Sign-In plugin to use real env values only when its required iOS URL
 * scheme is available.
 * @param {Array<string | [string, Record<string, string>]>} plugins
 * @param {{ ios: string, android: string }} googleMapsKeys from resolveGoogleMapsKeys()
 * @returns {Array<string | [string, Record<string, string>]>}
 */
function resolvePlugins(plugins = [], googleMapsKeys = resolveGoogleMapsKeys()) {
  const iosUrlScheme = process.env.EXPO_PUBLIC_GOOGLE_IOS_URL_SCHEME;
  const androidClientId = process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID;
  const hasValidGoogleIosUrlScheme =
    typeof iosUrlScheme === 'string' &&
    iosUrlScheme.startsWith(GOOGLE_IOS_URL_SCHEME_PREFIX) &&
    iosUrlScheme.length > GOOGLE_IOS_URL_SCHEME_PREFIX.length;
  const hasValidGoogleAndroidClientId =
    typeof androidClientId === 'string' && androidClientId.trim().length > 0;

  return plugins.flatMap(plugin => {
    const pluginName = Array.isArray(plugin) ? plugin[0] : plugin;

    if (pluginName === '@config-plugins/react-native-branch') {
      const apiKey = process.env.EXPO_PUBLIC_BRANCH_KEY;
      const rawDomain = process.env.EXPO_PUBLIC_BRANCH_DOMAIN;
      const domain = rawDomain?.replace(/^https?:\/\//, '').replace(/\/$/, '');

      if (!apiKey || !domain) {
        if (APP_ENV === 'production') {
          console.warn(
            '[build-time warning] Branch deferred linking is disabled because EXPO_PUBLIC_BRANCH_KEY ' +
              'or EXPO_PUBLIC_BRANCH_DOMAIN is missing. Production builds will succeed, but Branch deep ' +
              'links will not be configured.'
          );
        }
        return [];
      }

      return [
        [
          pluginName,
          {
            apiKey,
            iosAppDomain: domain,
            iosUniversalLinkDomains: [domain],
          },
        ],
      ];
    }

    if (pluginName === 'expo-build-properties') {
      // Attach the Android R8 keep rules. app.json stays the source of truth
      // for every other build property (including the enableMinify /
      // enableShrinkResources flags these rules protect); only the rules text
      // is injected here so it can live in a real .pro file.
      const existingPluginConfig = Array.isArray(plugin) ? plugin[1] || {} : {};
      return [
        [
          pluginName,
          {
            ...existingPluginConfig,
            android: {
              ...(existingPluginConfig.android || {}),
              extraProguardRules: ANDROID_PROGUARD_RULES,
            },
          },
        ],
      ];
    }

    if (pluginName === '@stripe/stripe-react-native') {
      // Force the plugin's merchantIdentifier to the single source of truth
      // so the entitlement app.config.js generates (see APPLE_PAY_MERCHANT_ID
      // above) always matches what Xcode signs into the binary.
      const existingPluginConfig = Array.isArray(plugin) ? plugin[1] || {} : {};
      return [[pluginName, { ...existingPluginConfig, merchantIdentifier: APPLE_PAY_MERCHANT_ID }]];
    }

    if (pluginName === 'react-native-maps') {
      // app.json does not interpolate `${VAR}` strings, so the keys have to be
      // injected here. Previously iOS shipped the literal placeholder as its
      // GMSApiKey and Android shipped no com.google.android.geo.API_KEY at all,
      // which crashes the Maps SDK the first time any MapView mounts. When a key
      // is absent the JS side (lib/config/maps.ts) falls back to Apple Maps on
      // iOS and hides maps on Android instead of crashing.
      const { ios: iosKey, android: androidKey } = googleMapsKeys;
      if (APP_ENV === 'production' && (!iosKey || !androidKey)) {
        console.warn(
          '[build-time warning] Google Maps is disabled on ' +
            [!iosKey && 'iOS (EXPO_GOOGLE_MAPS_IOS_KEY)', !androidKey && 'Android (EXPO_GOOGLE_MAPS_ANDROID_KEY)']
              .filter(Boolean)
              .join(' and ') +
            ' because the key is missing. iOS falls back to Apple Maps; Android hides map views.'
        );
      }
      return [
        [
          pluginName,
          {
            ...(iosKey ? { iosGoogleMapsApiKey: iosKey } : {}),
            ...(androidKey ? { androidGoogleMapsApiKey: androidKey } : {}),
          },
        ],
      ];
    }

    if (pluginName !== '@react-native-google-signin/google-signin') {
      return [plugin];
    }

    // Gate the plugin per platform. `iosUrlScheme` is an iOS-only value, so it
    // must NOT decide whether Android keeps the plugin: gating both platforms on
    // it dropped the plugin from the Android binary whenever the iOS scheme was
    // missing or malformed, shipping Android with no native Google Sign-In
    // config while the JS button still rendered (see #727).
    if (!hasValidGoogleIosUrlScheme && !hasValidGoogleAndroidClientId) {
      // Neither platform is configured. CI/export validation intentionally runs
      // without Google Sign-In secrets, and dropping the plugin here lets
      // Metro/Expo export succeed while the app already treats Google Sign-In as
      // disabled; see app/auth/sign-in-form.tsx and lib/config/validation.ts.
      return [];
    }

    // The config plugin's iOS step throws without an `iosUrlScheme`. A placeholder
    // is only acceptable for Android builds; on iOS builds fail fast so we don't
    // ship a binary with a dummy scheme and broken Google Sign-In.
    if (process.env.EAS_BUILD_PLATFORM === 'ios' && !hasValidGoogleIosUrlScheme) {
      throw new Error(
        '[FATAL] Missing/invalid EXPO_PUBLIC_GOOGLE_IOS_URL_SCHEME for an iOS build. Refusing to inject a placeholder.'
      );
    }

    const googlePluginConfig = {
      iosUrlScheme: hasValidGoogleIosUrlScheme
        ? iosUrlScheme
        : `${GOOGLE_IOS_URL_SCHEME_PREFIX}placeholder`,
    };
    if (hasValidGoogleAndroidClientId) {
      googlePluginConfig.androidClientId = androidClientId.trim();
    }

    return [[pluginName, googlePluginConfig]];
  });
}

/** Coerce a config/env value to a trimmed string, or '' for anything non-string. */
function asString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** Native Google Maps SDK keys; '' when unset. */
function resolveGoogleMapsKeys() {
  return {
    ios: asString(process.env.EXPO_GOOGLE_MAPS_IOS_KEY),
    android: asString(process.env.EXPO_GOOGLE_MAPS_ANDROID_KEY),
  };
}

/**
 * Resolve the Edge Functions base URL deterministically.
 * The value must be identical on a developer machine and on EAS or the
 * fingerprint runtime version diverges and published updates stop matching
 * the build. Deriving from EXPO_PUBLIC_SUPABASE_URL guarantees that whenever
 * the explicit override is absent (or not a string) on one of the two sides.
 */
function resolveSupabaseFunctionsUrl(config) {
  const explicit =
    asString(process.env.EXPO_PUBLIC_SUPABASE_FUNCTIONS_URL) ||
    asString(config.extra && config.extra.EXPO_PUBLIC_SUPABASE_FUNCTIONS_URL);
  const supabaseUrl =
    asString(process.env.EXPO_PUBLIC_SUPABASE_URL) ||
    asString(config.extra && config.extra.EXPO_PUBLIC_SUPABASE_URL);
  const derived = supabaseUrl ? `${supabaseUrl.replace(/\/+$/, '')}/functions/v1` : '';
  const resolved = (explicit || derived).replace(/\/+$/, '');
  return resolved || null;
}

module.exports = ({ config }) => {
  // Resolved once so the plugin keys and the runtime flags can't disagree.
  const googleMapsKeys = resolveGoogleMapsKeys();
  const baseScheme = config.scheme || config.slug || config.name || 'bountyexpo';
  let result = {
    ...config,
    // "BOUNTY (Staging)" / "BOUNTY (Dev)" on the home screen.
    ...(appVariant ? { name: `${config.name}${appVariant.nameSuffix}` } : {}),
    // Override icon for dev/preview builds when an env-specific asset exists.
    ...(envIcon ? { icon: envIcon } : {}),
    // Ensure a scheme is always present at runtime so Linking works in
    // Expo Go / dev environments. Allow override via `EXPO_SCHEME` env var
    // or an existing `config.scheme` / `config.slug` / `config.name`.
    // Non-production variants get their own scheme so a link meant for one
    // installed app never opens the other (lib/config/app-scheme.ts reads it).
    scheme:
      process.env.EXPO_SCHEME || (appVariant ? `${baseScheme}${appVariant.schemeSuffix}` : baseScheme),
    ios: {
      ...(config.ios || {}),
      ...(appVariant && config.ios && config.ios.bundleIdentifier
        ? { bundleIdentifier: `${config.ios.bundleIdentifier}${appVariant.bundleIdSuffix}` }
        : {}),
      // Force the Apple Pay entitlement to the single source of truth
      // (lib/config/apple-pay.json) regardless of what's hand-edited in
      // app.json, so the native build can never silently diverge from the
      // merchant ID the JS runtime initializes Stripe with.
      entitlements: {
        ...((config.ios && config.ios.entitlements) || {}),
        'com.apple.developer.in-app-payments': [APPLE_PAY_MERCHANT_ID],
      },
    },
    android: {
      ...(config.android || {}),
      // Allow EAS file secret to provide google-services.json.
      // Create the secret with:
      //   eas secret:create --scope project --name GOOGLE_SERVICES_JSON --type file --value ./google-services.json
      //
      // Only use the secret's path when the file is actually there. A local
      // `eas build` loads the EAS env vars too, so GOOGLE_SERVICES_JSON becomes
      // the builder's path (.../eas-environment-secrets/<hash>), which doesn't
      // exist on this machine. The fingerprint then silently drops the file
      // and the local runtimeVersion no longer matches the one EAS computes
      // ("Runtime version mismatch" in Configure expo-updates). The fingerprint
      // hashes this file by contents only, so the local copy matches EAS.
      googleServicesFile:
        (process.env.GOOGLE_SERVICES_JSON &&
          fs.existsSync(path.resolve(process.cwd(), process.env.GOOGLE_SERVICES_JSON)) &&
          process.env.GOOGLE_SERVICES_JSON) ||
        (config.android && config.android.googleServicesFile) ||
        './google-services.json',
      // Override Android adaptive icon foreground for dev/preview builds.
      ...(envIcon
        ? {
            adaptiveIcon: {
              ...((config.android && config.android.adaptiveIcon) || {}),
              foregroundImage: envIcon,
            },
          }
        : {}),
    },
    plugins: resolvePlugins(config.plugins, googleMapsKeys),
    extra: {
      ...(config.extra || {}),
      APP_ENV,
      EXPO_PUBLIC_API_URL:
        asString(process.env.EXPO_PUBLIC_API_URL) ||
        asString(process.env.EXPO_PUBLIC_API_BASE_URL) ||
        asString(config.extra && config.extra.EXPO_PUBLIC_API_URL) ||
        null,
      EXPO_PUBLIC_SUPABASE_URL:
        asString(process.env.EXPO_PUBLIC_SUPABASE_URL) ||
        asString(config.extra && config.extra.EXPO_PUBLIC_SUPABASE_URL) ||
        null,
      EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY:
        asString(process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY) ||
        asString(config.extra && config.extra.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY) ||
        null,
      // Legacy anon key: read only when no publishable key is set. Remove once
      // the legacy keys are retired.
      EXPO_PUBLIC_SUPABASE_ANON_KEY:
        asString(process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY) ||
        asString(config.extra && config.extra.EXPO_PUBLIC_SUPABASE_ANON_KEY) ||
        null,
      EXPO_PUBLIC_SUPABASE_FUNCTIONS_URL: resolveSupabaseFunctionsUrl(config),
      EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY:
        asString(process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY) ||
        asString(config.extra && config.extra.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY) ||
        null,
      // Whether the native binary was built with a Google Maps key. Only the
      // booleans are exposed; read via lib/config/maps.ts. A bundle whose
      // manifest lacks these flags (any build before this change) is treated
      // as "no key", which is what those binaries actually have.
      googleMapsIosKeyConfigured: !!googleMapsKeys.ios,
      googleMapsAndroidKeyConfigured: !!googleMapsKeys.android,
    },
  };

  // Disable Android release lint checks to prevent Maven Central rate-limit
  // failures (HTTP 429) during generateReleaseLintModel tasks, which download
  // lint-only JARs not needed for AAB/APK output.
  result = withAppBuildGradle(result, c => {
    if (!c.modResults.contents.includes('checkReleaseBuilds')) {
      c.modResults.contents = c.modResults.contents.replace(
        /android\s*\{/,
        'android {\n    lintOptions { checkReleaseBuilds false }\n'
      );
    }
    return c;
  });

  // Strip restricted photo/video permissions (READ_MEDIA_IMAGES, READ_MEDIA_VIDEO,
  // etc.) from the generated Android manifest. Bounty only uses the system photo
  // picker for user-initiated selection and must not request these permissions
  // (Google Play policy compliance).
  result = withRemoveMediaPermissions(result);

  // Stripe Identity crashes natively on Android unless AppTheme is a Material
  // Components theme (GitHub #808). Requires a new native build to take effect.
  result = withMaterialAppTheme(result);

  // Drop the template's `sourceURL(for bridge: RCTBridge)` override from the
  // generated AppDelegate — RCTBridge no longer exists under RN 0.83 +
  // new architecture, and leaving it in breaks the iOS build.
  // Registered last so it runs after any plugin that injects into the
  // AppDelegate's config-plugin extension point.
  result = withNewArchAppDelegate(result);

  return result;
};
