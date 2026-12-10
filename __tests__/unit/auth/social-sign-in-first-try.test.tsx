/**
 * Social sign-in failing on the first try (2026-12-03).
 *
 * - Android Google: the browser flow never returned a token (176 starts, 0
 *   token exchanges in 90 days), so Android now uses the native account picker.
 * - AUTH_ATTEMPT_FAILED carries `user_initiated`, true only for a real cancel,
 *   so automatic closes (`dismiss`) stop counting as cancels.
 * - Apple failures say which side failed (Apple's sheet vs Supabase /token)
 *   and carry the HTTP status and server message.
 */

import { act, renderHook, waitFor } from '@testing-library/react-native';
import { Platform } from 'react-native';

let googleResponse: unknown = null;
const promptAsync = jest.fn();
const signInWithIdToken = jest.fn();
const appleSignInAsync = jest.fn();

jest.mock('expo-auth-session', () => ({ ResponseType: { IdToken: 'id_token' } }));
jest.mock('expo-auth-session/providers/google', () => ({
  useIdTokenAuthRequest: () => [{ url: 'https://accounts.google.com' }, googleResponse, promptAsync],
}));
jest.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: jest.fn() }));
jest.mock('expo-apple-authentication', () => ({
  isAvailableAsync: jest.fn().mockResolvedValue(false),
  signInAsync: (...a: unknown[]) => appleSignInAsync(...a),
  AppleAuthenticationScope: { FULL_NAME: 0, EMAIL: 1 },
}));
jest.mock('lib/supabase', () => ({
  supabase: { auth: { signInWithIdToken: (...a: unknown[]) => signInWithIdToken(...a) } },
}));
jest.mock('lib/utils/auth-diagnostics', () => ({
  runAuthStageWithTimeout: ({ run }: { run: (s: AbortSignal) => PromiseLike<unknown> }) =>
    Promise.resolve(run(new AbortController().signal)),
}));

const nativeSignIn = jest.fn();
const nativeConfigure = jest.fn();
jest.mock('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: {
    configure: (...a: unknown[]) => nativeConfigure(...a),
    hasPlayServices: jest.fn().mockResolvedValue(true),
    signIn: (...a: unknown[]) => nativeSignIn(...a),
  },
  statusCodes: { SIGN_IN_CANCELLED: '12501', IN_PROGRESS: 'IN_PROGRESS' },
  isErrorWithCode: (e: any) => e != null && typeof e.code === 'string',
}));

const capture = jest.fn();
jest.mock('lib/posthog', () => ({ capture: (...a: unknown[]) => capture(...a) }));

const WEB_CLIENT_ID = 'web-123.apps.googleusercontent.com';

function failures() {
  return capture.mock.calls.filter(([e]) => e === 'AUTH_ATTEMPT_FAILED').map(([, p]) => p);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { useSocialAuth: hookUnderTest } = require('../../../hooks/useSocialAuth');

// Platform.OS and the client-ID env vars are read on every render, so setting
// them before renderHook is enough (isolateModules would load a second React).
function loadHook(os: 'ios' | 'android') {
  jest.replaceProperty(Platform, 'OS', os);
  return hookUnderTest as typeof import('../../../hooks/useSocialAuth').useSocialAuth;
}

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  googleResponse = null;
  capture.mockClear();
  promptAsync.mockReset().mockResolvedValue(undefined);
  signInWithIdToken.mockReset().mockResolvedValue({ data: {}, error: null });
  appleSignInAsync.mockReset();
  nativeSignIn.mockReset();
  nativeConfigure.mockReset();
  process.env = {
    ...ORIGINAL_ENV,
    EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: WEB_CLIENT_ID,
    EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID: 'android-123.apps.googleusercontent.com',
    EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: 'ios-123.apps.googleusercontent.com',
  };
});

afterEach(() => {
  process.env = ORIGINAL_ENV;
  jest.restoreAllMocks();
});

describe('social-auth-failure helpers', () => {
  it('counts only a non-Android cancel as user initiated', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isUserInitiatedGooglePromptResult } = require('../../../lib/auth/social-auth-failure');
    jest.replaceProperty(Platform, 'OS', 'ios');
    expect(isUserInitiatedGooglePromptResult('cancel')).toBe(true);
    expect(isUserInitiatedGooglePromptResult('dismiss')).toBe(false);
    jest.replaceProperty(Platform, 'OS', 'android');
    expect(isUserInitiatedGooglePromptResult('cancel')).toBe(false);
    expect(isUserInitiatedGooglePromptResult('dismiss')).toBe(false);
  });

  it('keeps status and message but redacts emails and caps length', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { describeAuthError } = require('../../../lib/auth/social-auth-failure');
    const out = describeAuthError({
      status: 500,
      name: 'AuthApiError',
      message: `Database error saving new user a.person@privaterelay.appleid.com ${'x'.repeat(400)}`,
    });
    expect(out.http_status).toBe(500);
    expect(out.error_name).toBe('AuthApiError');
    expect(out.error_message).toContain('[email]');
    expect(out.error_message).not.toContain('privaterelay');
    expect(out.error_message!.length).toBeLessThanOrEqual(200);
  });

  it('points a Google configuration error to email, not to a retry', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { socialAuthRetryMessage } = require('../../../lib/auth/social-auth-failure');
    const configError = socialAuthRetryMessage('google', 'prompt', { code: 'google_native_10' });
    expect(configError).toMatch(/use email/i);
    expect(configError).not.toMatch(/try again|closed before/i);
    expect(socialAuthRetryMessage('google', 'prompt', { code: 'google_native_threw' })).toMatch(
      /closed before it finished/
    );
  });
});

describe('browser Google flow', () => {
  it('marks an automatic dismiss as not user initiated and tells the person to retry', async () => {
    googleResponse = { type: 'dismiss' };
    const useSocialAuth = loadHook('ios');
    const { result } = renderHook(() => useSocialAuth());
    await waitFor(() => expect(failures()).toHaveLength(1));
    expect(failures()[0]).toMatchObject({ error_code: 'google_prompt_dismiss', user_initiated: false });
    expect(result.current.error).toMatch(/try again/i);
  });

  it('marks an iOS cancel as user initiated, with no message', async () => {
    googleResponse = { type: 'cancel' };
    const useSocialAuth = loadHook('ios');
    const { result } = renderHook(() => useSocialAuth());
    await waitFor(() => expect(failures()).toHaveLength(1));
    expect(failures()[0]).toMatchObject({ user_initiated: true, outcome: 'cancelled' });
    expect(result.current.error).toBeNull();
  });
});

describe('native Google picker on Android', () => {
  it('is ready without an AuthRequest and exchanges the native id token', async () => {
    nativeSignIn.mockResolvedValue({ type: 'success', data: { idToken: 'native-token' } });
    const useSocialAuth = loadHook('android');
    const { result } = renderHook(() => useSocialAuth());
    expect(result.current.googleReady).toBe(true);

    await act(async () => {
      await result.current.promptGoogleSignIn();
    });

    expect(promptAsync).not.toHaveBeenCalled();
    expect(nativeConfigure).toHaveBeenCalledWith(expect.objectContaining({ webClientId: WEB_CLIENT_ID }));
    expect(signInWithIdToken).toHaveBeenCalledWith({ provider: 'google', token: 'native-token' });
    expect(result.current.googleSessionReady).toBe(true);
    expect(failures()).toHaveLength(0);
  });

  it('records a real cancel as user initiated, with no message', async () => {
    nativeSignIn.mockResolvedValue({ type: 'cancelled', data: null });
    const useSocialAuth = loadHook('android');
    const { result } = renderHook(() => useSocialAuth());
    await act(async () => {
      await result.current.promptGoogleSignIn();
    });
    expect(failures()[0]).toMatchObject({ prompt_kind: 'native', user_initiated: true });
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('shows Google with only the web client ID set: the picker never uses the Android one', () => {
    // Only the web ID: under jest Platform.select does not follow the replaced
    // Platform.OS, so the iOS ID is cleared too or it would mask the result.
    delete process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID;
    delete process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
    const useSocialAuth = loadHook('android');
    const { result } = renderHook(() => useSocialAuth());
    expect(result.current.isGoogleConfigured).toBe(true);
    expect(result.current.googleReady).toBe(true);
  });

  it('is not configured when neither the picker nor a platform client ID is available', () => {
    // All three cleared: under jest, Platform.select does not follow the
    // replaced Platform.OS, so a remaining iOS ID would count.
    delete process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID;
    delete process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
    delete process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
    const useSocialAuth = loadHook('android');
    const { result } = renderHook(() => useSocialAuth());
    expect(result.current.isGoogleConfigured).toBe(false);
  });

  it('falls back to the browser flow when no web client ID is configured', async () => {
    delete process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
    const useSocialAuth = loadHook('android');
    const { result } = renderHook(() => useSocialAuth());
    await act(async () => {
      await result.current.promptGoogleSignIn();
    });
    expect(nativeSignIn).not.toHaveBeenCalled();
    expect(promptAsync).toHaveBeenCalledTimes(1);
  });
});

describe('Apple failures say which side failed', () => {
  it('ERR_REQUEST_UNKNOWN is an Apple prompt failure, not a Supabase one', async () => {
    appleSignInAsync.mockRejectedValue(
      Object.assign(new Error('The authorization attempt failed for an unknown reason'), {
        code: 'ERR_REQUEST_UNKNOWN',
      })
    );
    const useSocialAuth = loadHook('ios');
    const { result } = renderHook(() => useSocialAuth());
    await act(async () => {
      await result.current.signInWithApple();
    });
    expect(signInWithIdToken).not.toHaveBeenCalled();
    expect(failures()[0]).toMatchObject({
      error_code: 'ERR_REQUEST_UNKNOWN',
      failure_stage: 'apple_prompt',
      user_initiated: false,
    });
    expect(result.current.error).toMatch(/Continue with Apple to try again/);
  });

  it('a 500 from /token carries the status and server message', async () => {
    appleSignInAsync.mockResolvedValue({ identityToken: 'apple-token' });
    signInWithIdToken.mockResolvedValue({
      data: {},
      error: Object.assign(new Error('Database error saving new user'), {
        name: 'AuthApiError',
        status: 500,
        code: 'unexpected_failure',
      }),
    });
    const useSocialAuth = loadHook('ios');
    const { result } = renderHook(() => useSocialAuth());
    await act(async () => {
      await result.current.signInWithApple();
    });
    expect(failures()[0]).toMatchObject({
      error_code: 'unexpected_failure',
      failure_stage: 'apple_token_exchange',
      http_status: 500,
      error_name: 'AuthApiError',
      error_message: 'Database error saving new user',
      user_initiated: false,
    });
    expect(result.current.error).toMatch(/in a moment/);
  });

  it('a real Apple cancel stays silent and unlogged', async () => {
    appleSignInAsync.mockRejectedValue(Object.assign(new Error('canceled'), { code: 'ERR_REQUEST_CANCELED' }));
    const useSocialAuth = loadHook('ios');
    const { result } = renderHook(() => useSocialAuth());
    await act(async () => {
      await result.current.signInWithApple();
    });
    expect(failures()).toHaveLength(0);
    expect(result.current.error).toBeNull();
  });
});

// Last in the file: a configuration error turns Google off for the rest of the
// module's life (the app session), so it would hide Google in later tests.
describe('native Google DEVELOPER_ERROR', () => {
  it('reports the code, points to email, and hides Google for the session', async () => {
    nativeSignIn.mockRejectedValue(Object.assign(new Error('DEVELOPER_ERROR'), { code: '10' }));
    const useSocialAuth = loadHook('android');
    const { result } = renderHook(() => useSocialAuth());
    expect(result.current.isGoogleConfigured).toBe(true);
    await act(async () => {
      await result.current.promptGoogleSignIn();
    });
    expect(failures()[0]).toMatchObject({
      error_code: 'google_native_10',
      prompt_kind: 'native',
      user_initiated: false,
    });
    expect(result.current.error).toMatch(/use email/i);
    expect(result.current.error).not.toMatch(/closed before/i);
    expect(signInWithIdToken).not.toHaveBeenCalled();
    expect(result.current.isGoogleConfigured).toBe(false);

    const { result: later } = renderHook(() => useSocialAuth());
    expect(later.current.isGoogleConfigured).toBe(false);
  });
});
