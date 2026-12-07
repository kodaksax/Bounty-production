/**
 * Native Google account picker for Android.
 *
 * Why: the expo-auth-session browser flow has never completed on Android.
 * Over the 90 days to 2026-12-03, Android logged 176 Google prompt starts
 * from 78 people and zero `google_token_exchange` events, so no Google id
 * token ever reached the app. The Chrome custom tab returns `dismiss` as soon
 * as the app is foregrounded, racing the redirect URL, and the recordings show
 * the sheet opening and closing with no touch.
 *
 * `@react-native-google-signin/google-signin` has been in package.json (and
 * therefore autolinked into every binary) since 2025-10-05, with its config
 * plugin in app.json, but nothing called it. `GoogleSignin.signIn()` opens
 * the full account picker. It is not One Tap, which closes by itself when no
 * saved credential exists. The returned id token's audience is the WEB client
 * ID, which Supabase's Google provider must list.
 *
 * iOS and web stay on the browser flow: Google tokens do reach Supabase there
 * (224 iOS token exchanges in the same window).
 */

import { Platform } from 'react-native';

type GoogleSigninModule = typeof import('@react-native-google-signin/google-signin');

let cachedModule: GoogleSigninModule | null | undefined;
let configuredFor: string | null = null;
let configErrorSeen = false;

/**
 * DEVELOPER_ERROR (code 10): the app's signing SHA-1 is not on an Android
 * OAuth client in the web client's Google Cloud project. Only a change in the
 * Google Cloud console fixes it, so a retry fails the same way.
 */
const CONFIG_ERROR_CODES = new Set(['google_native_10', 'google_native_developer_error']);

export function isGoogleConfigErrorCode(code: unknown): boolean {
  return typeof code === 'string' && CONFIG_ERROR_CODES.has(code);
}

/**
 * True after a configuration error in this app session. Google sign-in then
 * stays hidden until the app restarts, so people go to email instead of
 * tapping a button that cannot work.
 */
export function hasNativeGoogleConfigError(): boolean {
  return configErrorSeen;
}

function loadModule(): GoogleSigninModule | null {
  if (cachedModule !== undefined) return cachedModule;
  try {
    // The library resolves its native half with TurboModuleRegistry.getEnforcing,
    // which throws when the binary lacks it, so a failed require means "not here".
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedModule = require('@react-native-google-signin/google-signin') as GoogleSigninModule;
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}

function isRealClientId(id: string | undefined): id is string {
  return typeof id === 'string' && id.trim().length > 0 && !id.includes('placeholder');
}

/** True when this device should use the native picker instead of the browser flow. */
export function shouldUseNativeGoogleSignIn(webClientId: string | undefined): boolean {
  return Platform.OS === 'android' && isRealClientId(webClientId) && loadModule() !== null;
}

export type NativeGoogleResult =
  | { type: 'success'; idToken: string }
  | { type: 'cancelled' }
  | { type: 'error'; code: string; message: string };

/**
 * Open the native account picker. Never throws: every outcome comes back as a
 * result so callers can log it and show a message.
 */
export async function signInWithNativeGoogle(webClientId: string): Promise<NativeGoogleResult> {
  const mod = loadModule();
  if (!mod) {
    return { type: 'error', code: 'google_native_unavailable', message: 'Native Google sign-in is not in this build.' };
  }
  const { GoogleSignin, isErrorWithCode, statusCodes } = mod;
  try {
    if (configuredFor !== webClientId) {
      GoogleSignin.configure({ webClientId, offlineAccess: false });
      configuredFor = webClientId;
    }
    await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
    const response = await GoogleSignin.signIn();
    if (response.type === 'cancelled') return { type: 'cancelled' };
    const idToken = response.data?.idToken;
    if (!idToken) {
      return { type: 'error', code: 'google_native_no_id_token', message: 'Google did not return an id token.' };
    }
    return { type: 'success', idToken };
  } catch (e: unknown) {
    if (isErrorWithCode(e)) {
      if (e.code === statusCodes.SIGN_IN_CANCELLED) return { type: 'cancelled' };
      const code = `google_native_${String(e.code).toLowerCase()}`;
      if (isGoogleConfigErrorCode(code)) configErrorSeen = true;
      return { type: 'error', code, message: e.message };
    }
    return {
      type: 'error',
      code: 'google_native_threw',
      message: e instanceof Error ? e.message : String(e),
    };
  }
}
