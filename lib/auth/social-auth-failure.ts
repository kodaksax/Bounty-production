/**
 * Shared rules for reporting a failed Google / Apple sign-in, used by both
 * copies of the social flow (app/auth/sign-in-form.tsx and
 * hooks/useSocialAuth.ts) so the two can't drift apart.
 *
 * Three jobs:
 *  - `user_initiated` on AUTH_ATTEMPT_FAILED: true only when the person
 *    actually backed out. An automatic close (the Android browser returning
 *    `dismiss`, Apple's ERR_REQUEST_UNKNOWN) is false, so dashboards stop
 *    counting those as cancels.
 *  - What a Supabase signInWithIdToken rejection said (HTTP status, error
 *    name, server message), so a 500 from /token can be matched to the auth
 *    logs instead of arriving as a bare `unexpected_failure`.
 *  - The retry message shown to the person in place of a raw native string.
 */

import { Platform } from 'react-native';
import { isGoogleConfigErrorCode } from './google-native';

export type SocialAuthMethod = 'google' | 'apple';

/** The code expo-apple-authentication throws when the person closes the sheet. */
export const APPLE_CANCELED_CODE = 'ERR_REQUEST_CANCELED';

/**
 * True only for a cancel the person chose.
 *
 * The expo-auth-session browser flow returns:
 *  - `cancel` on iOS / web when the person closes the sheet or taps Cancel on
 *    the system "wants to use google.com to sign in" alert: a real cancel.
 *  - `cancel` on Android only when the custom tab never opened, which is not a
 *    choice.
 *  - `dismiss` when the app returns to the foreground without the redirect.
 *    On Android this happens even when Google did redirect but the app's
 *    foreground event won the race against the redirect URL, which is the
 *    "sheet opens and closes by itself" in the recordings. Never a real cancel.
 */
export function isUserInitiatedGooglePromptResult(type: string): boolean {
  return type === 'cancel' && Platform.OS !== 'android';
}

const EMAIL_PATTERN = /[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}/gi;
const MAX_MESSAGE_LENGTH = 200;

/**
 * Analytics-safe fields from an auth error. Supabase's AuthApiError carries
 * the HTTP status and the server's message and code (e.g. 500 / "Database
 * error saving new user" / unexpected_failure). Email addresses are redacted
 * and the message is capped so a person's details never reach PostHog.
 */
export function describeAuthError(error: unknown): {
  http_status: number | null;
  error_name: string | null;
  error_message: string | null;
} {
  const e = (error ?? {}) as { status?: unknown; name?: unknown; message?: unknown };
  const status = typeof e.status === 'number' ? e.status : null;
  const name = typeof e.name === 'string' && e.name ? e.name : null;
  const rawMessage = typeof e.message === 'string' ? e.message : '';
  const message = rawMessage
    ? rawMessage.replace(EMAIL_PATTERN, '[email]').slice(0, MAX_MESSAGE_LENGTH)
    : null;
  return { http_status: status, error_name: name, error_message: message };
}

/**
 * The message shown after a failed social sign-in. Every message says what to
 * do next: try again, or use email. A Google configuration error (see
 * isGoogleConfigErrorCode) cannot succeed on retry, so it points to email only.
 */
export function socialAuthRetryMessage(
  method: SocialAuthMethod,
  stage: 'prompt' | 'token_exchange',
  error?: unknown
): string {
  const provider = method === 'google' ? 'Google' : 'Apple';
  if (stage === 'token_exchange') {
    const status = describeAuthError(error).http_status;
    if (status !== null && status >= 500) {
      return `We couldn't finish signing you in with ${provider} just now. Please tap Continue with ${provider} again in a moment, or use email.`;
    }
    return `${provider} sign-in didn't go through. Please tap Continue with ${provider} to try again, or use email.`;
  }
  if (method === 'apple') {
    return "Apple sign-in didn't finish. Please tap Continue with Apple to try again. If it keeps happening, check you're signed in to iCloud in Settings, or use email.";
  }
  if (isGoogleConfigErrorCode((error as { code?: unknown } | undefined)?.code)) {
    return 'Google sign-in does not work on this device at this time. Please use email to continue.';
  }
  return 'Google sign-in closed before it finished. Please tap Continue with Google to try again, or use email.';
}
