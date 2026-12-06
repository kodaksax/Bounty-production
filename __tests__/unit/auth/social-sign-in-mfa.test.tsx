/**
 * Google and Apple sign-in for an account with a second factor go to the
 * challenge screen instead of handing the caller a session to route into the
 * app (AUTH-01).
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';

let googleResponse: unknown = null;
jest.mock('expo-auth-session', () => ({ ResponseType: { IdToken: 'id_token' } }));
jest.mock('expo-auth-session/providers/google', () => ({
  useIdTokenAuthRequest: () => [{ url: 'https://accounts.google.com' }, googleResponse, jest.fn()],
}));
jest.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: jest.fn() }));
jest.mock('expo-apple-authentication', () => ({
  isAvailableAsync: jest.fn().mockResolvedValue(true),
  signInAsync: jest.fn().mockResolvedValue({ identityToken: 'apple-identity-token' }),
  AppleAuthenticationScope: { FULL_NAME: 0, EMAIL: 1 },
}));
const mockSignInWithIdToken = jest.fn();
jest.mock('lib/supabase', () => ({
  supabase: { auth: { signInWithIdToken: (...a: unknown[]) => mockSignInWithIdToken(...a) } },
}));
jest.mock('lib/utils/auth-diagnostics', () => ({
  runAuthStageWithTimeout: ({ run }: { run: (s: AbortSignal) => PromiseLike<unknown> }) =>
    Promise.resolve(run(new AbortController().signal)),
}));
jest.mock('lib/posthog', () => ({ capture: jest.fn() }));
const mockReplace = jest.fn();
jest.mock('expo-router', () => ({ router: { replace: (...a: unknown[]) => mockReplace(...a) } }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useSocialAuth } = require('../../../hooks/useSocialAuth');

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256' })}.${encode(payload)}.sig`;
}

function session(aal: 'aal1' | 'aal2', factors: unknown[]) {
  return {
    access_token: jwt({ sub: 'u1', aal }),
    user: { id: 'u1', factors },
  };
}

const VERIFIED = [{ id: 'f1', factor_type: 'totp', status: 'verified' }];

beforeEach(() => {
  googleResponse = null;
  mockReplace.mockClear();
  mockSignInWithIdToken.mockReset();
});

describe('Apple sign-in', () => {
  it('sends a two-factor account to the challenge and tells the caller not to route', async () => {
    mockSignInWithIdToken.mockResolvedValue({ data: { session: session('aal1', VERIFIED) }, error: null });
    const { result } = renderHook(() => useSocialAuth());

    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.signInWithApple();
    });

    expect(ok).toBe(false);
    expect(mockReplace).toHaveBeenCalledWith('/auth/mfa-challenge');
    expect(result.current.error).toBeNull();
  });

  it('hands an account without a second factor back to the caller as before', async () => {
    mockSignInWithIdToken.mockResolvedValue({ data: { session: session('aal1', []) }, error: null });
    const { result } = renderHook(() => useSocialAuth());

    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.signInWithApple();
    });

    expect(ok).toBe(true);
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

describe('Google sign-in', () => {
  it('does not report a ready session for a two-factor account', async () => {
    mockSignInWithIdToken.mockResolvedValue({ data: { session: session('aal1', VERIFIED) }, error: null });
    googleResponse = { type: 'success', params: { id_token: 'google-id-token' } };

    const { result } = renderHook(() => useSocialAuth());

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/auth/mfa-challenge'));
    expect(result.current.googleSessionReady).toBe(false);
  });

  it('still reports a ready session once the account is at aal2', async () => {
    mockSignInWithIdToken.mockResolvedValue({ data: { session: session('aal2', VERIFIED) }, error: null });
    googleResponse = { type: 'success', params: { id_token: 'google-id-token' } };

    const { result } = renderHook(() => useSocialAuth());

    await waitFor(() => expect(result.current.googleSessionReady).toBe(true));
    expect(mockReplace).not.toHaveBeenCalled();
  });
});
