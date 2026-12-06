/**
 * Client-side two-factor gate (AUTH-01).
 *
 * A session at aal1 for an account with a verified second factor must be sent
 * to /auth/mfa-challenge and kept out of the app, whether it was restored at
 * launch or arrived through a sign-in. If the level can't be read for such an
 * account, the session is removed from the device instead of being left in
 * place.
 */
import { act, render, renderHook, waitFor } from '@testing-library/react-native';
import React from 'react';

jest.mock('../../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: jest.fn(),
      refreshSession: jest.fn(),
      signOut: jest.fn(async () => ({ error: null })),
      startAutoRefresh: jest.fn(),
      stopAutoRefresh: jest.fn(),
      onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
    },
  },
  isSupabaseConfigured: true,
  supabaseEnv: { mismatch: false },
  PROJECT_STORAGE_KEY: 'test-project-storage-key',
}));
jest.mock('../../lib/services/auth-profile-service', () => ({
  authProfileService: { setSession: jest.fn(async () => undefined), subscribe: jest.fn(() => jest.fn()) },
}));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { identifyUser: jest.fn(), trackEvent: jest.fn(), reset: jest.fn() },
}));
jest.mock('../../app/hooks/useBountyDraft', () => ({
  clearBountyDraftForUser: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../lib/services/cached-data-service', () => ({
  cachedDataService: { clearAll: jest.fn(() => Promise.resolve()) },
}));
jest.mock('../../lib/auth-session-storage', () => ({
  clearAllSessionData: jest.fn(() => Promise.resolve()),
  incrementStartupTimeoutCount: jest.fn(() => Promise.resolve(1)),
  resetStartupTimeoutCount: jest.fn(() => Promise.resolve()),
  readPersistedSession: jest.fn(() => Promise.resolve(null)),
}));
jest.mock('../../services/marketingAttribution', () => ({
  performMarketingAttribution: jest.fn(() => Promise.resolve()),
}));

const reactNative = require('react-native');
if (!reactNative.AppState || typeof reactNative.AppState.addEventListener !== 'function') {
  reactNative.AppState = { addEventListener: jest.fn(() => ({ remove: jest.fn() })) };
}

const { supabase } = require('../../lib/supabase');
const AuthProvider = require('../../providers/auth-provider').default;
const {
  assessSessionMfa,
  isMfaChallengeRequired,
  setMfaChallengeRequired,
} = require('../../lib/auth/mfa-gate');

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`;
}

const VERIFIED_FACTOR = [{ id: 'f1', factor_type: 'totp', status: 'verified' }];

function sessionWith(aal: string | null, factors: unknown[] = VERIFIED_FACTOR, token?: string) {
  return {
    access_token: token ?? jwt(aal ? { sub: 'user-1', aal } : { sub: 'user-1' }),
    refresh_token: 'refresh',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: 'user-1', email_confirmed_at: '2024-01-01T00:00:00Z', factors },
  };
}

describe('assessSessionMfa', () => {
  it('requires the challenge for an aal1 session with a verified factor', () => {
    expect(assessSessionMfa(sessionWith('aal1'))).toBe('challenge_required');
  });

  it('is satisfied at aal2', () => {
    expect(assessSessionMfa(sessionWith('aal2'))).toBe('satisfied');
  });

  it('is satisfied when the account has no verified factor', () => {
    expect(assessSessionMfa(sessionWith('aal1', []))).toBe('satisfied');
    expect(
      assessSessionMfa(sessionWith('aal1', [{ id: 'f', factor_type: 'totp', status: 'unverified' }]))
    ).toBe('satisfied');
  });

  it('cannot decide when the token is unreadable and a factor exists', () => {
    expect(assessSessionMfa(sessionWith(null, VERIFIED_FACTOR, 'not-a-jwt'))).toBe('indeterminate');
  });

  it('is satisfied with no session', () => {
    expect(assessSessionMfa(null)).toBe('satisfied');
  });
});

describe('AuthProvider two-factor gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setMfaChallengeRequired(null);
  });

  async function restore(session: unknown) {
    (supabase.auth.getSession as jest.Mock).mockResolvedValue({ data: { session }, error: null });
    render(
      <AuthProvider>
        <></>
      </AuthProvider>
    );
    await waitFor(() => expect(supabase.auth.getSession).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
  }

  it('holds a restored aal1 session of a two-factor account at the challenge', async () => {
    await restore(sessionWith('aal1'));
    await waitFor(() => expect(isMfaChallengeRequired()).toBe(true));
    expect(supabase.auth.signOut).not.toHaveBeenCalled();
  });

  it('lets a restored aal2 session through', async () => {
    await restore(sessionWith('aal2'));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(isMfaChallengeRequired()).toBe(false);
  });

  it('signs out on this device when the level of a two-factor session cannot be read', async () => {
    await restore(sessionWith(null, VERIFIED_FACTOR, 'not-a-jwt'));
    await waitFor(() => expect(supabase.auth.signOut).toHaveBeenCalledWith({ scope: 'local' }));
    expect(isMfaChallengeRequired()).toBe(true);
  });

  it('clears the gate once the challenge is verified', async () => {
    let listener: ((event: string, session: unknown) => void) | undefined;
    (supabase.auth.onAuthStateChange as jest.Mock).mockImplementation(cb => {
      listener = cb;
      return { data: { subscription: { unsubscribe: jest.fn() } } };
    });
    await restore(sessionWith('aal1'));
    await waitFor(() => expect(isMfaChallengeRequired()).toBe(true));

    await act(async () => {
      listener?.('MFA_CHALLENGE_VERIFIED', sessionWith('aal2'));
    });

    expect(isMfaChallengeRequired()).toBe(false);
  });

  it('gates a sign-in event (Google/Apple/password) at aal1', async () => {
    let listener: ((event: string, session: unknown) => void) | undefined;
    (supabase.auth.onAuthStateChange as jest.Mock).mockImplementation(cb => {
      listener = cb;
      return { data: { subscription: { unsubscribe: jest.fn() } } };
    });
    await restore(null);
    expect(isMfaChallengeRequired()).toBe(false);

    await act(async () => {
      listener?.('SIGNED_IN', sessionWith('aal1'));
    });

    expect(isMfaChallengeRequired()).toBe(true);

    await act(async () => {
      listener?.('SIGNED_OUT', null);
    });
    expect(isMfaChallengeRequired()).toBe(false);
  });
});

describe('session monitor redirect', () => {
  const mockReplace = jest.fn();
  let mockPathname = '/tabs/bounty-app';

  beforeAll(() => {
    jest.doMock('expo-router', () => ({
      useRouter: () => ({ replace: mockReplace }),
      usePathname: () => mockPathname,
    }));
    jest.doMock('../../lib/utils/session-handler', () => ({
      checkSessionExpiration: jest.fn(async () => ({ isExpired: false, expiresAt: null, needsRefresh: false, hasSession: true })),
      onSessionExpiration: jest.fn(() => jest.fn()),
      setupAuthStateListener: jest.fn(() => jest.fn()),
      startSessionMonitoring: jest.fn(() => jest.fn()),
    }));
  });

  beforeEach(() => {
    mockReplace.mockClear();
    setMfaChallengeRequired(null);
  });

  it('replaces an app screen with the challenge while it is required', () => {
    const { useSessionMonitor } = require('../../hooks/useSessionMonitor');
    setMfaChallengeRequired('user-1');
    mockPathname = '/tabs/bounty-app';

    renderHook(() => useSessionMonitor({ enabled: true }));

    expect(mockReplace).toHaveBeenCalledWith('/auth/mfa-challenge');
  });

  it('leaves auth screens and the root gate alone', () => {
    const { useSessionMonitor } = require('../../hooks/useSessionMonitor');
    setMfaChallengeRequired('user-1');

    mockPathname = '/auth/sign-in-form';
    renderHook(() => useSessionMonitor({ enabled: true }));
    mockPathname = '/';
    renderHook(() => useSessionMonitor({ enabled: true }));

    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('does nothing when the challenge is not required', () => {
    const { useSessionMonitor } = require('../../hooks/useSessionMonitor');
    mockPathname = '/tabs/bounty-app';

    renderHook(() => useSessionMonitor({ enabled: true }));

    expect(mockReplace).not.toHaveBeenCalled();
  });
});
