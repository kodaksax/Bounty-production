import Constants from 'expo-constants';

/** The App Store app's deep-link scheme (app.json `expo.scheme`). */
export const PRODUCTION_APP_SCHEME = 'bountyexpo-workspace';

const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/i;

/**
 * The deep-link scheme of the binary that is actually running.
 *
 * app.config.js gives non-production variants their own scheme
 * (`bountyexpo-workspace-staging`, `bountyexpo-workspace-dev`) so they can be
 * installed next to the App Store app. Links this app mints for itself (auth
 * email callbacks, payment return URLs) must use that scheme, or iOS hands
 * them to whichever app owns the production scheme.
 *
 * Read from the embedded/OTA manifest, which always describes this binary:
 * an update only reaches a build whose fingerprint (which includes the
 * scheme) matches. Falls back to the production scheme when the manifest is
 * unavailable or the value is not a valid scheme.
 */
export function getAppScheme(): string {
  const raw = Constants.expoConfig?.scheme;
  const scheme = Array.isArray(raw) ? raw[0] : raw;
  return typeof scheme === 'string' && SCHEME_PATTERN.test(scheme) ? scheme : PRODUCTION_APP_SCHEME;
}
