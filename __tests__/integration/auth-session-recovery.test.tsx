/**
 * AuthProvider session recovery (AUTH-05, AUTH-06, AUTH-11).
 *
 * - A refresh that fails on the network keeps the session, whatever the
 *   platform's error text ("Network request failed" on React Native).
 * - "Connection interrupted" (isAuthStale) ends when the refresh token is
 *   rejected or the session is signed out, so the root gate can show sign-in.
 * - Signing out a banned/suspended account is marked intentional, so no
 *   "Session expired" prompt covers the account-status screen.
 */
import { act, render, waitFor } from '@testing-library/react-native';
import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import React, { useContext } from 'react';

jest.mock('../../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: jest.fn(),
      refreshSession: jest.fn(),
      signOut: jest.fn(async () => ({ error: null })),
      startAutoRefresh: jest.fn(),
      stopAutoRefresh: jest.fn(),
      onAuthStateChange: jest.fn(),
    },
  },
  isSupabaseConfigured: true,
  supabaseEnv: { mismatch: false },
  PROJECT_STORAGE_KEY: 'test-project-storage-key',
}));
let mockProfileListener: ((profile: unknown) => void) | undefined;
jest.mock('../../lib/services/auth-profile-service', () => ({
  authProfileService: {
    setSession: jest.fn(async () => undefined),
    subscribe: jest.fn((listener: (profile: unknown) => void) => {
      mockProfileListener = listener;
      return jest.fn();
    }),
  },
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
const authSessionStorage = require('../../lib/auth-session-storage');
const AuthProvider = require('../../providers/auth-provider').default;
const { AuthContext } = require('../../hooks/use-auth-context');
const { clearIntentionalSignOut, isSignOutIntentional } = require('../../lib/utils/session-handler');

type AuthListener = (event: string, session: unknown) => Promise<void> | void;
let authListener: AuthListener | undefined;

const session = {
  access_token: 'token',
  refresh_token: 'refresh',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: 'user-1', email_confirmed_at: '2024-01-01T00:00:00Z' },
};

function renderWithContext() {
  let captured: any;
  const Capture = () => {
    captured = useContext(AuthContext);
    return null;
  };
  render(
    <AuthProvider>
      <Capture />
    </AuthProvider>
  );
  return () => captured;
}

beforeEach(() => {
  jest.clearAllMocks();
  clearIntentionalSignOut();
  authListener = undefined;
  mockProfileListener = undefined;
  (supabase.auth.onAuthStateChange as jest.Mock).mockImplementation((cb: AuthListener) => {
    authListener = cb;
    return { data: { subscription: { unsubscribe: jest.fn() } } };
  });
});

describe('refresh failures', () => {
  it('keeps the session when a refresh fails with React Native network text', async () => {
    (supabase.auth.getSession as jest.Mock).mockResolvedValue({ data: { session }, error: null });
    (supabase.auth.refreshSession as jest.Mock).mockResolvedValue({
      data: { session: null },
      error: new AuthRetryableFetchError('Network request failed', 0),
    });
    const getContext = renderWithContext();
    await waitFor(() => expect(getContext()?.session?.user?.id).toBe('user-1'));

    await act(async () => {
      await getContext().attemptRefresh();
    });

    expect(getContext()?.session?.user?.id).toBe('user-1');
  });

  it('leaves "connection interrupted" when the refresh token is rejected', async () => {
    // Offline cold start with an expired persisted session: stale state.
    (supabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: null },
      error: new AuthRetryableFetchError('Network request failed', 0),
    });
    (authSessionStorage.readPersistedSession as jest.Mock).mockResolvedValue({
      ...session,
      expires_at: Math.floor(Date.now() / 1000) - 60,
    });
    const getContext = renderWithContext();
    await waitFor(() => expect(getContext()?.isAuthStale).toBe(true), { timeout: 8000 });

    (supabase.auth.refreshSession as jest.Mock).mockResolvedValue({
      data: { session: null },
      error: new AuthApiError('Invalid Refresh Token: Refresh Token Not Found', 400, 'refresh_token_not_found'),
    });
    await act(async () => {
      await getContext().attemptRefresh();
    });

    expect(getContext()?.isAuthStale).toBe(false);
    expect(getContext()?.session).toBeNull();
  }, 15000);

  it('leaves "connection interrupted" on SIGNED_OUT', async () => {
    (supabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: null },
      error: new AuthRetryableFetchError('Network request failed', 0),
    });
    (authSessionStorage.readPersistedSession as jest.Mock).mockResolvedValue({
      ...session,
      expires_at: Math.floor(Date.now() / 1000) - 60,
    });
    const getContext = renderWithContext();
    await waitFor(() => expect(getContext()?.isAuthStale).toBe(true), { timeout: 8000 });

    await act(async () => {
      await authListener?.('SIGNED_OUT', null);
    });

    expect(getContext()?.isAuthStale).toBe(false);
  }, 15000);
});

describe('blocked account sign-out', () => {
  it('is marked intentional so no "Session expired" prompt appears', async () => {
    (supabase.auth.getSession as jest.Mock).mockResolvedValue({ data: { session }, error: null });
    const getContext = renderWithContext();
    await waitFor(() => expect(getContext()?.session?.user?.id).toBe('user-1'));

    await act(async () => {
      mockProfileListener?.({ id: 'user-1', account_status: 'banned' });
    });

    await waitFor(() => expect(supabase.auth.signOut).toHaveBeenCalledWith({ scope: 'global' }));
    expect(isSignOutIntentional()).toBe(true);
    expect(getContext()?.accountBlockedReason).toBe('banned');
  });
});
