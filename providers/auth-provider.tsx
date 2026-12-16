import AsyncStorage from '@react-native-async-storage/async-storage';
import { isAuthRetryableFetchError, type Session } from '@supabase/supabase-js';
import { AuthContext } from 'hooks/use-auth-context';
import { DEFERRED_PUSH_REGISTRATION_KEY } from 'lib/constants';
import { cachedDataService } from 'lib/services/cached-data-service';
import { notificationService } from 'lib/services/notification-service';
import { offlineQueueService } from 'lib/services/offline-queue-service';
import {
    PropsWithChildren,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { AppState, AppStateStatus } from 'react-native';
import { clearBountyDraftForUser } from '../app/hooks/useBountyDraft';
import { clearWorkDraftsForUser } from '../lib/storage/work-draft';
import {
    clearAllSessionData,
    incrementStartupTimeoutCount,
    readPersistedSession,
    resetStartupTimeoutCount,
} from '../lib/auth-session-storage';
import { analyticsService } from '../lib/services/analytics-service';
import { authProfileService } from '../lib/services/auth-profile-service';
import { getSentry } from '../lib/services/sentry-init';
import { assessSessionMfa, setMfaChallengeRequired } from '../lib/auth/mfa-gate';
import { isAuthNetworkError } from '../lib/auth/auth-network-error';
import { signOutOnThisDevice } from '../lib/auth/sign-out';
import { isSupabaseConfigured, PROJECT_STORAGE_KEY, supabase, supabaseEnv } from '../lib/supabase';
import {
    getNetworkSnapshot,
    logAuthLifecycleEvent,
    runAuthStageWithTimeout,
} from '../lib/utils/auth-diagnostics';
import { AUTH_RETRY_CONFIG, generateCorrelationId, isTimeoutError } from '../lib/utils/auth-errors';
import { getDeviceServiceabilityContext } from '../lib/utils/serviceable-region';
import {
    resolveSupabaseAuthSubscription,
    safeUnsubscribe,
    SupabaseAuthSubscription,
} from '../lib/utils/supabase-subscription';
import { performMarketingAttribution } from '../services/marketingAttribution';
import { setSupportSignedIn } from '../lib/services/support-service';

type AuthData = {
  session: Session | null | undefined;
  isLoading: boolean;
  profile: any;
  isLoggedIn: boolean;
};

/**
 * Token refresh threshold in milliseconds (5 minutes before expiration)
 * Proactively refresh the token when it's close to expiring
 */
const TOKEN_REFRESH_THRESHOLD_MS = 5 * 60 * 1000;

/**
 * Number of consecutive startup session-restore timeouts before the stored
 * session is purged. One timeout may be a transient network stall; a repeated
 * failure loop (the production bug) warrants clearing the session so the next
 * launch starts clean.
 */
const STARTUP_TIMEOUT_PURGE_THRESHOLD = 2;

/**
 * Backoff between startup getSession() retries when refreshing an expired
 * access token fails with a retryable network error (the radio is often not
 * up yet on a cold start). gotrue keeps the session in storage on those
 * errors, so a retry usually succeeds; only after these does startup fall
 * back to the persisted session instead of treating the user as signed out.
 */
const RETRYABLE_RESTORE_BACKOFF_MS = [1_000, 2_000];

export default function AuthProvider({ children }: PropsWithChildren) {
  const __DEV__flag = typeof __DEV__ !== 'undefined' && __DEV__;
  // Centralized logging helpers
  const devLog = (...args: any[]) => {
    if (__DEV__flag) console.log(...args);
  };

  const reportWarning = (message: any, extra?: any) => {
    try {
      const Sentry = getSentry?.();
      if (Sentry && typeof (Sentry as any).captureMessage === 'function') {
        (Sentry as any).captureMessage(String(message), { level: 'warning', extra });
      }
    } catch (_) {}
    if (__DEV__flag) console.warn(message, extra);
  };

  const reportError = (err: any, context?: any) => {
    try {
      const Sentry = getSentry?.();
      if (Sentry) {
        if (err instanceof Error && typeof (Sentry as any).captureException === 'function') {
          (Sentry as any).captureException(err);
        } else if (typeof (Sentry as any).captureMessage === 'function') {
          (Sentry as any).captureMessage(String(context ?? err), { level: 'error', extra: err });
        }
      }
    } catch (_) {}
    if (__DEV__flag) console.error(context ?? '', err);
  };
  const [session, setSession] = useState<Session | undefined | null>();
  // The support chat sends a guest session only while signed out. Who the
  // server treats as the owner of a conversation is always decided from the
  // access token on the server, so a stale value here can never show one
  // account another's conversations.
  useEffect(() => {
    setSupportSignedIn(Boolean(session?.access_token));
  }, [session]);
  const [profile, setProfile] = useState<any>();
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isEmailVerified, setIsEmailVerified] = useState<boolean>(false);
  const [isAuthStale, setIsAuthStale] = useState<boolean>(false);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState<boolean>(false);
  const [accountBlockedReason, setAccountBlockedReason] = useState<'banned' | 'suspended' | null>(
    null
  );
  // See AuthData.environmentError in hooks/use-auth-context.tsx — set only
  // when checkEnvironmentIntegrity() refused the connection, never on a
  // timeout or a real signed-out state.
  const [environmentError, setEnvironmentError] = useState<boolean>(false);
  // Prevents re-triggering signOut() on every profile re-notification while a
  // block is already being handled (fetchAndSyncProfile can notify listeners
  // more than once for the same status: cached value, then fresh value).
  const accountBlockHandledRef = useRef(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isRefreshingRef = useRef<boolean>(false);
  const refreshPromiseRef = useRef<Promise<void> | null>(null); // Store in-flight promise
  const isMountedRef = useRef<boolean>(true);
  const isInitializingRef = useRef<boolean>(true);
  const profileFetchCompletedRef = useRef<boolean>(false);
  const sessionIdRef = useRef<string | null>(null);
  const lastProfileLogRef = useRef<string | null>(null);
  // Track previous user ID so we can clear their data when they sign out or switch
  const previousUserIdRef = useRef<string | null>(null);
  // AppState refresh-control refs – declared here (not inside useEffect) so the
  // values survive across re-renders and are guaranteed to be the same closure
  // instance used by the listener callback.
  const appStateOpInFlightRef = useRef<boolean>(false);
  const pendingAppStateRef = useRef<AppStateStatus | null>(null);

  /**
   * Records whether this session still has to pass the two-factor challenge
   * (lib/auth/mfa-gate.ts); the root gate and the session monitor keep the
   * user on /auth/mfa-challenge until it does. Pure and synchronous, so it is
   * safe inside the onAuthStateChange callback. When the level can't be read
   * for an account that has a second factor, the session is removed from this
   * device instead of being left usable.
   */
  const applyMfaGate = (current: Session | null | undefined) => {
    const userId = current?.user?.id ?? null;
    if (!current || !userId) {
      setMfaChallengeRequired(null);
      return;
    }
    const assessment = assessSessionMfa(current);
    if (assessment === 'satisfied') {
      setMfaChallengeRequired(null);
      return;
    }
    setMfaChallengeRequired(userId);
    if (assessment === 'indeterminate') {
      reportWarning('[AuthProvider] Session assurance level unreadable; signing out on this device');
      // Deferred off gotrue's auth lock (this can run inside onAuthStateChange).
      setTimeout(() => {
        void signOutOnThisDevice({ scope: 'local' });
      }, 0);
    }
  };

  /**
   * Manually refresh the session token with promise-based queueing
   * If a refresh is already in progress, subsequent calls wait for it to complete
   */
  const refreshTokenNow = async () => {
    // If refresh is in progress, wait for it instead of returning early
    if (refreshPromiseRef.current) {
      devLog('[AuthProvider] Refresh already in progress, waiting for completion');
      return refreshPromiseRef.current;
    }

    // Check if component is still mounted
    if (!isMountedRef.current) {
      devLog('[AuthProvider] Component unmounted, skipping refresh');
      return;
    }

    // Create and store the refresh promise
    refreshPromiseRef.current = (async () => {
      isRefreshingRef.current = true;

      try {
        devLog('[AuthProvider] Attempting to refresh token...');
        const { data, error } = await supabase.auth.refreshSession();

        if (error) {
          reportError(error, '[AuthProvider] Token refresh failed:');

          // Distinguish between network errors and auth errors. auth-js
          // reports every transport failure (offline, timeout, 502/503/504)
          // as AuthRetryableFetchError, whatever the platform's message text
          // ("Network request failed" on React Native).
          const isNetworkError = isAuthNetworkError(error);

          if (isNetworkError) {
            devLog('[AuthProvider] Network error during refresh, will retry');
            // If the token is already expired, mark the auth as stale so UIs can show offline fallback
            try {
              const currentSession = session;
              const now = Date.now();
              if (
                !currentSession ||
                (currentSession.expires_at && currentSession.expires_at * 1000 <= now)
              ) {
                setIsAuthStale(true);
              }
            } catch {}
            // Don't clear session on transient network errors, let it be retried
            return;
          }

          // On permanent auth failure, clear session and let user re-authenticate.
          // Leave the "connection interrupted" state too: retrying can't help,
          // and the root gate must be free to show sign-in.
          if (isMountedRef.current) {
            setSession(null);
            setIsAuthStale(false);
            try {
              await authProfileService.setSession(null);
            } catch (e) {
              // Profile service errors shouldn't block auth flow
              // These can occur when service is unavailable or during tests
              reportWarning('[AuthProvider] Profile service unavailable during session clear:', e);
            }
          }
          return;
        }

        if (data.session) {
          devLog('[AuthProvider] Token refreshed successfully');
          // Clear stale flag on success
          setIsAuthStale(false);
          if (isMountedRef.current) {
            applyMfaGate(data.session);
            setSession(data.session);
            try {
              await authProfileService.setSession(data.session);
            } catch (e) {
              // Profile service errors shouldn't block auth flow
              // These can occur when service is unavailable or during tests
              reportWarning('[AuthProvider] Profile service unavailable during session update:', e);
            }

            // Schedule next refresh
            scheduleTokenRefresh(data.session);
          }
        } else {
          reportWarning('[AuthProvider] Token refresh returned no session');
          if (isMountedRef.current) {
            setSession(null);
            setIsAuthStale(false);
            try {
              await authProfileService.setSession(null);
            } catch (e) {
              // Profile service errors shouldn't block auth flow
              // These can occur when service is unavailable or during tests
              reportWarning('[AuthProvider] Profile service unavailable during session clear:', e);
            }
          }
        }
      } catch (error) {
        reportError(error, '[AuthProvider] Unexpected error refreshing token:');
        if (isAuthNetworkError(error)) {
          if (isMountedRef.current) setIsAuthStale(true);
          return;
        }
        if (isMountedRef.current) {
          setSession(null);
          setIsAuthStale(false);
          try {
            await authProfileService.setSession(null);
          } catch (e) {
            // Profile service errors shouldn't block auth flow
            // These can occur when service is unavailable or during tests
            reportWarning('[AuthProvider] Profile service unavailable during session clear:', e);
          }
        }
      } finally {
        isRefreshingRef.current = false;
        refreshPromiseRef.current = null; // Clear promise after completion
      }
    })();

    return refreshPromiseRef.current;
  };

  // Ref indirection so `attemptRefresh` (exposed on context) can have a
  // permanently stable identity via useCallback([]) while still always
  // invoking the latest `refreshTokenNow` closure (which reads current
  // `session` state). Updated on every render — no effect needed since a
  // plain assignment during render is enough to keep it current before
  // attemptRefresh could possibly be called.
  const refreshTokenNowRef = useRef(refreshTokenNow);
  refreshTokenNowRef.current = refreshTokenNow;

  const attemptRefresh = useCallback(async () => {
    try {
      await refreshTokenNowRef.current();
    } catch (e) {
      reportWarning('[AuthProvider] attemptRefresh failed', e);
    }
  }, []);

  /**
   * Schedule automatic token refresh before expiration
   * @param session - The session to schedule refresh for. If null or missing expires_at, no refresh is scheduled.
   */
  const scheduleTokenRefresh = (session: Session | null) => {
    // Clear any existing timer
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }

    // If no session or no expiration timestamp, nothing to refresh
    if (!session?.expires_at) {
      return;
    }

    // Check if component is still mounted
    if (!isMountedRef.current) {
      return;
    }

    // Supabase returns expires_at as Unix timestamp in seconds, convert to milliseconds
    const expiresAt = session.expires_at * 1000;
    const now = Date.now();
    const timeUntilExpiry = expiresAt - now;

    // If already expired, refresh immediately
    if (timeUntilExpiry <= 0) {
      devLog('[AuthProvider] Token expired, refreshing immediately');
      refreshTokenNow();
      return;
    }

    // Schedule refresh 5 minutes before expiration
    // If token expires sooner than threshold, refreshIn will be 0 (immediate refresh)
    const refreshIn = Math.max(0, timeUntilExpiry - TOKEN_REFRESH_THRESHOLD_MS);

    devLog('[AuthProvider] Scheduling token refresh in', Math.floor(refreshIn / 1000), 'seconds');

    refreshTimerRef.current = setTimeout(() => {
      devLog('[AuthProvider] Proactive token refresh triggered');
      refreshTokenNow();
    }, refreshIn);
  };

  // Fetch the session once, and subscribe to auth state changes
  useEffect(() => {
    isMountedRef.current = true;
    isInitializingRef.current = true;
    profileFetchCompletedRef.current = false;

    const fetchSession = async () => {
      const correlationId = generateCorrelationId('auth_provider_init');
      const startedAt = new Date().toISOString();
      const startedAtMs = Date.now();
      setIsLoading(true);
      let sessionFound = false;

      logAuthLifecycleEvent({
        correlationId,
        stage: 'auth-provider:fetchSession',
        status: 'started',
        startedAt,
        metadata: { isSupabaseConfigured },
      });

      // If Supabase isn't configured (e.g. running in a test or local dev without envs),
      // avoid calling the client which may resolve to a stub/proxy and produce
      // confusing errors like a primitive 'http://localhost' being reported.
      if (!isSupabaseConfigured) {
        reportWarning('[AuthProvider] Supabase not configured - skipping session fetch');
        setSession(null);
        try {
          await authProfileService.setSession(null);
        } catch (e) {
          reportWarning('[AuthProvider] Profile service unavailable during session clear:', e);
        }
        setIsLoading(false);
        isInitializingRef.current = false;
        return;
      }

      // The gotrue round-trip failed (timed out or network error), but the
      // session bytes live on this device. Read them directly so an offline /
      // unreachable-backend cold start does not present as "you have been
      // logged out." Returns true when it settled the auth state (or the
      // provider unmounted), false when nothing usable is persisted.
      const recoverFromPersistedSession = async (): Promise<boolean> => {
        const persisted = await readPersistedSession(PROJECT_STORAGE_KEY).catch(() => null);
        if (!isMountedRef.current) return true;
        if (!persisted) return false;

        const expiresAtMs = (persisted.expires_at ?? 0) * 1000;
        const stillValid = expiresAtMs > Date.now();

        if (stillValid) {
          // Locally valid access token — restore the authenticated
          // experience and let auto-refresh reconcile with the server
          // once connectivity returns.
          reportWarning('[AuthProvider] Restored session from local storage after startup failure');
          sessionFound = true;
          const localSession = persisted as unknown as Session;
          applyMfaGate(localSession);
          setSession(localSession);
          setIsAuthStale(false);
          sessionIdRef.current = localSession.user?.id ?? null;
          previousUserIdRef.current = sessionIdRef.current;
          void offlineQueueService.setActiveUser(sessionIdRef.current).catch(() => undefined);
          profileFetchCompletedRef.current = true;
          setIsEmailVerified(
            Boolean(
              (localSession.user as any)?.email_confirmed_at ||
              (localSession.user as any)?.confirmed_at
            )
          );
          setIsLoading(false);
          scheduleTokenRefresh(localSession);
          void authProfileService.setSession(localSession).catch(() => {});
          return true;
        }

        // Persisted but expired: the refresh token may still be good, so
        // surface the retryable "connection interrupted" state instead of
        // discarding a recoverable session. Arm gotrue's auto-refresh loop so
        // the app recovers on its own once the network is back — the
        // AppState listener only arms it on a foreground *change*, which a
        // cold start never fires. Its TOKEN_REFRESHED clears the stale flag.
        setIsAuthStale(true);
        setIsLoading(false);
        void Promise.resolve()
          .then(() => supabase.auth.startAutoRefresh())
          .catch(() => {});
        return true;
      };

      try {
        devLog('[AuthProvider] fetchSession START');
        try {
          // Add breadcrumb for Sentry to capture device occurrences of session fetch
          // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
          const Sentry = require('@sentry/react-native');
          if (Sentry && typeof Sentry.addBreadcrumb === 'function') {
            Sentry.addBreadcrumb({
              category: 'auth',
              message: 'fetchSession start',
              level: 'info',
            });
          }
        } catch (e) {
          // ignore if Sentry not available
        }
        const restoreSession = () =>
          runAuthStageWithTimeout({
            correlationId,
            stage: 'auth-provider:getSession',
            timeoutMs: AUTH_RETRY_CONFIG.AUTH_TIMEOUT,
            run: () => supabase.auth.getSession(),
            metadata: { surface: 'auth-provider', reason: 'startup-session-restore' },
          });
        let result = await restoreSession();
        // An expired access token is refreshed inside getSession(). If that
        // refresh hits a network error, gotrue returns { session: null, error }
        // but keeps the session in storage — this is not a sign-out. Retry
        // briefly while the loading screen is still up.
        for (const delayMs of RETRYABLE_RESTORE_BACKOFF_MS) {
          if (!result.error || !isAuthRetryableFetchError(result.error)) break;
          if (!isMountedRef.current) return;
          await new Promise(resolve => setTimeout(resolve, delayMs));
          if (!isMountedRef.current) return;
          result = await restoreSession();
        }
        const {
          data: { session },
          error,
        } = result;

        if (!isMountedRef.current) return;

        if (error) {
          reportError(error, '[AuthProvider] Error fetching session:');
          // Still unreachable after the retries: fall back to the persisted
          // session rather than showing the sign-in form. A real auth failure
          // (revoked / invalid refresh token) is not retryable, and gotrue has
          // already removed the session for it — that still signs the user out.
          if (isAuthRetryableFetchError(error) && (await recoverFromPersistedSession())) {
            return;
          }
          if (!isMountedRef.current) return;
          setSession(null);
          try {
            await authProfileService.setSession(null);
          } catch (e) {
            // Profile service errors shouldn't block auth flow
            // These can occur when service is unavailable or during tests
            reportWarning('[AuthProvider] Profile service unavailable during session clear:', e);
          }
        } else if (session) {
          devLog('[AuthProvider] fetchSession: session exists, syncing profile');
          try {
            const Sentry = getSentry?.();
            if (Sentry && typeof Sentry.addBreadcrumb === 'function') {
              Sentry.addBreadcrumb({
                category: 'auth',
                message: 'session found on startup',
                level: 'info',
                data: { userId: session.user.id },
              });
            }
          } catch (_) {}
          // Valid session found
          sessionFound = true;
          devLog('[AuthProvider] Session loaded: authenticated');
          // Successful startup session restore — clear any accumulated timeout count.
          void resetStartupTimeoutCount().catch(e => {
            reportWarning('[AuthProvider] Failed to reset startup timeout count:', e);
          });
          // Before the session is published: a restored aal1 session of an
          // account with a second factor must land on the challenge, not in
          // the app.
          applyMfaGate(session);
          setSession(session);
          sessionIdRef.current = session.user.id;
          previousUserIdRef.current = session.user.id;
          void offlineQueueService.setActiveUser(session.user.id).catch(() => undefined);

          // Silent session restore must identify every launch so a fresh
          // anonymous distinct id (after reset/reinstall) merges back to the
          // stable server-side user id.
          void Promise.resolve()
            .then(() => {
              const serviceability = getDeviceServiceabilityContext();
              return analyticsService.identifyUser(session.user.id, {
                email: session.user.email,
                ...serviceability,
              });
            })
            .catch(() => {});
          try {
            const Sentry = getSentry?.();
            if (Sentry && typeof Sentry.setUser === 'function') {
              Sentry.setUser({
                id: session.user.id,
                email: session.user.email,
              });
            }
          } catch {
            // ignore
          }

          // Sync session with auth profile service.
          // Race against a timeout so a slow/unavailable network on app restore
          // never blocks setIsLoading(false) indefinitely. setSession continues
          // in the background and notifies listeners when the profile arrives.
          let sessionSyncTimeout: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              authProfileService.setSession(session),
              new Promise<void>(resolve => {
                sessionSyncTimeout = setTimeout(resolve, 8_000);
              }),
            ]);
            profileFetchCompletedRef.current = true;
          } catch (e) {
            // Profile service errors shouldn't block auth flow
            // These can occur when service is unavailable or during tests
            reportWarning('[AuthProvider] Profile service unavailable during session sync:', e);
            // Even on error, mark as completed to avoid blocking
            profileFetchCompletedRef.current = true;
          } finally {
            if (sessionSyncTimeout) {
              clearTimeout(sessionSyncTimeout);
            }
          }

          // Explicitly clear loading now that profile fetch is complete (or timed out).
          // The profile subscription fires during setSession() while
          // profileFetchCompletedRef is still false, so it cannot clear loading
          // on its own. Forcing it here ensures we never get stuck in a
          // loading state waiting for a notification that won't come.
          if (isMountedRef.current) {
            setIsLoading(false);
          }

          // Email verification gate: Check if email is verified
          // Priority: session.user?.email_confirmed_at > profile.email_verified > false
          const verified = Boolean(session.user?.email_confirmed_at || session.user?.confirmed_at);
          setIsEmailVerified(verified);

          // Schedule automatic token refresh
          if (isMountedRef.current) {
            scheduleTokenRefresh(session);
          }
        } else {
          // No error but also no session (user not logged in)
          devLog('[AuthProvider] Session loaded: not authenticated');
          // Successful startup completion (signed out state) — clear any accumulated timeout count.
          void resetStartupTimeoutCount().catch(e => {
            reportWarning('[AuthProvider] Failed to reset startup timeout count:', e);
          });
          setSession(null);
          try {
            await authProfileService.setSession(null);
          } catch (e) {
            // Profile service errors shouldn't block auth flow
            // These can occur when service is unavailable or during tests
            reportWarning('[AuthProvider] Profile service unavailable during session clear:', e);
          }
        }
      } catch (error) {
        reportError(error, '[AuthProvider] Unexpected error fetching session:');

        // The environment guard (lib/config/env-guard.ts) refused to connect
        // because this bundle's Supabase URL doesn't match its immutable
        // build channel — e.g. a stale/misconfigured OTA update on a
        // production binary. This is a fatal client-init failure, not a
        // signed-out state: the persisted session is intentionally left
        // alone (a future correct OTA update must still be able to restore
        // it), so skip the timeout/purge handling below entirely and let the
        // root auth gate show a dedicated error screen instead of silently
        // falling through to "please sign in," which would wrongly read as
        // the user having been logged out.
        if (supabaseEnv.mismatch) {
          reportWarning(
            '[AuthProvider] Environment integrity check failed — session restore blocked, not signing out'
          );
          if (isMountedRef.current) {
            setEnvironmentError(true);
            setSession(null);
            try {
              await authProfileService.setSession(null);
            } catch (e) {
              reportWarning(
                '[AuthProvider] Profile service unavailable during env-guard clear:',
                e
              );
            }
          }
          return;
        }

        if (isTimeoutError(error) || (error as any)?.code === 'AUTH_STAGE_TIMEOUT') {
          reportWarning(
            '[AuthProvider] Session initialization timed out; showing retryable connection state'
          );
          // Increment the consecutive startup-timeout counter. Only purge the
          // stored session after STARTUP_TIMEOUT_PURGE_THRESHOLD consecutive
          // timeouts. One bad launch (transient network stall) doesn't force a
          // re-login; a repeating loop (the production bug: expired session →
          // stalled refresh → timeout → next launch replays the same refresh)
          // does get cleaned up. The counter is reset whenever a startup
          // session restore succeeds (see resetStartupTimeoutCount above).
          //
          // A device that is genuinely offline will time out on every launch
          // by definition — that must never count toward the purge threshold,
          // or a user who opens the app twice on a plane/subway loses a
          // perfectly valid session for a reason unrelated to the session
          // itself. Only count/purge when we have positive evidence the
          // network was reachable (so a real stalled-refresh loop, which
          // happens against a reachable backend, still gets cleaned up).
          let purged = false;
          try {
            const network = await getNetworkSnapshot();
            const isOffline =
              network.isConnected === false || network.isInternetReachable === false;
            if (isOffline) {
              reportWarning(
                '[AuthProvider] Startup session restore timed out while offline — keeping persisted session for retry once connectivity returns'
              );
            } else {
              const count = await incrementStartupTimeoutCount();
              reportWarning(
                `[AuthProvider] Startup timeout count: ${count} (purge threshold: ${STARTUP_TIMEOUT_PURGE_THRESHOLD})`
              );
              if (count >= STARTUP_TIMEOUT_PURGE_THRESHOLD) {
                await clearAllSessionData(PROJECT_STORAGE_KEY);
                await resetStartupTimeoutCount();
                purged = true;
                reportWarning('[AuthProvider] Purged stalled session after consecutive timeouts');
              }
            }
          } catch (e) {
            reportWarning('[AuthProvider] Failed to handle startup timeout count:', e);
          }

          if (!isMountedRef.current) return;

          // The gotrue round-trip stalled, but the session bytes live on this
          // device (see recoverFromPersistedSession).
          if (!purged && (await recoverFromPersistedSession())) {
            return;
          }
        }
        if (!isMountedRef.current) return;
        setSession(null);
        setIsAuthStale(false);
        try {
          await authProfileService.setSession(null);
        } catch (e) {
          // Profile service errors shouldn't block auth flow
          // These can occur when service is unavailable or during tests
          reportWarning('[AuthProvider] Profile service unavailable during session clear:', e);
        }
      } finally {
        logAuthLifecycleEvent({
          correlationId,
          stage: 'auth-provider:fetchSession',
          status: 'success',
          startedAt,
          finishedAt: new Date().toISOString(),
          elapsedMs: Date.now() - startedAtMs,
          metadata: {
            sessionFound,
            isInitializing: isInitializingRef.current,
          },
          outcome: sessionFound ? 'session_restored' : 'signed_out_state',
        });
        if (isMountedRef.current) {
          // Only set isLoading to false if there's no session
          // If there is a session, wait for the profile to load via subscription
          if (!sessionFound) {
            setIsLoading(false);
          }
          isInitializingRef.current = false;
        }
      }
    };

    fetchSession();

    let cleanupRequested = false;
    let subscription: SupabaseAuthSubscription | undefined;
    try {
      const maybeSub = supabase.auth.onAuthStateChange(
        async (_event: string, session: Session | null) => {
          const eventCorrelationId = generateCorrelationId(
            `auth_event_${String(_event).toLowerCase()}`
          );
          const eventStartedAt = new Date().toISOString();
          const eventStartedAtMs = Date.now();

          logAuthLifecycleEvent({
            correlationId: eventCorrelationId,
            stage: 'auth-provider:onAuthStateChange',
            status: 'started',
            startedAt: eventStartedAt,
            metadata: {
              event: _event,
              hasSession: !!session,
              userId: session?.user?.id ?? null,
            },
          });

          // Process auth state changes even during initialization to avoid missing SIGNED_IN
          // events that occur while the initial session fetch is in progress.
          // We rely on the subsequent logic (profile sync + timers) to be idempotent.

          // devLog('[AuthProvider] Auth state changed:', { event: _event, session: session ? 'present' : 'null' })

          if (!isMountedRef.current) return;

          // gotrue emits INITIAL_SESSION with a null session not only when
          // nobody is signed in but also when refreshing an expired token on
          // startup fails on the network — the session is still in storage.
          // fetchSession() owns the startup decision (retry, persisted-session
          // fallback, or genuine signed-out), so a null INITIAL_SESSION must not
          // clear the session or end the loading phase on its own. Doing so
          // flashed the sign-in form before the restore reached the feed.
          if (_event === 'INITIAL_SESSION' && !session) {
            logAuthLifecycleEvent({
              correlationId: eventCorrelationId,
              stage: 'auth-provider:onAuthStateChange',
              status: 'success',
              startedAt: eventStartedAt,
              finishedAt: new Date().toISOString(),
              elapsedMs: Date.now() - eventStartedAtMs,
              metadata: { event: _event },
              outcome: 'initial_session_null_deferred_to_fetch_session',
            });
            return;
          }

          // Any delivered session means the backend is reachable again —
          // leave the "connection interrupted" state (e.g. gotrue's
          // auto-refresh succeeded after a stalled cold start).
          if (session) {
            setIsAuthStale(false);
          }

          // Determine incoming/outgoing user IDs first. If this is a sign-in
          // that switches users, ensure we clear the previous user's persisted
          // data before we update the app auth state (which could cause UI to
          // read from AsyncStorage). This prevents cross-user leaks.
          const incomingUserId = session?.user?.id || null;
          const outgoingUserId = sessionIdRef.current;

          // If a different user is signing in, clear previous user's persisted data
          if (_event === 'SIGNED_IN' && incomingUserId) {
            if (__DEV__flag) console.log('[AuthProvider] SIGNED_IN detected, running user cleanup');
            const prevUser = previousUserIdRef.current ?? outgoingUserId;
            if (prevUser && prevUser !== incomingUserId) {
              // Fire-and-forget: this callback runs synchronously INSIDE gotrue's
              // auth lock, and signInWithPassword() awaits every onAuthStateChange
              // callback (via _notifyAllSubscribers) before it resolves. Awaiting
              // AsyncStorage cleanup here holds the lock open and stalls sign-in
              // (surfacing as the 15s "Sign-in is taking longer than expected."
              // timeout). The cleared data is only read after the deferred profile
              // sync below, so a fire-and-forget clear is safe against cross-user
              // leaks.
              void Promise.all([
                clearBountyDraftForUser(prevUser),
                clearWorkDraftsForUser(prevUser),
                cachedDataService.clearAll(),
              ]).catch(e => {
                reportError(e, '[AuthProvider] Data cleanup on user switch failed (non-critical)');
              });
            }
            // Record the new user after cleanup
            previousUserIdRef.current = incomingUserId;
          }

          // The offline queue sends only the signed-in user's items, and drops
          // items another account left on this device. Signed out pauses it.
          void offlineQueueService.setActiveUser(incomingUserId).catch(() => undefined);

          // If the authenticated user is changing (sign-in, user switch, or sign-out),
          // re-arm the loading gate so downstream consumers like `useAppBootstrap`
          // remain in their "loading" state until the profile fetch below completes.
          // Without this, there is a render window where `session` is the new user
          // but `profile` is still null/stale, which causes the root navigator to
          // make a routing decision (e.g. into onboarding) before the profile has
          // been hydrated — producing a visible onboarding flash for returning users.
          // The `isMountedRef.current` guard mirrors every other setState in this
          // handler and avoids "setState on unmounted component" warnings if the
          // listener fires after teardown. Sign-out is also a user change
          // (incomingUserId=null !== outgoingUserId) and benefits from the same
          // gate: useAppBootstrap moves loading → unauthenticated cleanly.
          const isUserChange = incomingUserId !== outgoingUserId;
          if (isUserChange && isMountedRef.current) {
            setIsLoading(true);
          }

          // Now update the session in state (after cleanup if applicable).
          // Every event re-evaluates the two-factor gate: SIGNED_IN at aal1,
          // MFA_CHALLENGE_VERIFIED at aal2, TOKEN_REFRESHED that newly lists a
          // factor, SIGNED_OUT clears it.
          applyMfaGate(session);
          setSession(session);
          sessionIdRef.current = incomingUserId;

          // Reset profile fetch flag for events that trigger profile fetch
          profileFetchCompletedRef.current = false;

          // Sync session with auth profile service — DEFERRED off gotrue's auth lock.
          //
          // This callback runs *synchronously inside* the Supabase auth storage lock
          // (gotrue's `_acquireLock`). `authProfileService.setSession()` hydrates the
          // profile by issuing `supabase.from(...)` queries, and every such query
          // internally calls `auth.getSession()` which re-acquires that same lock.
          // Awaiting the query here therefore DEADLOCKS: the query waits for the lock
          // to release, but the lock cannot release until this callback (and its
          // awaited work) returns. This is exactly the "dead-lock by using await on a
          // call to another method of the Supabase library" hazard documented on
          // onAuthStateChange.
          //
          // It surfaced on cold start with "remember me": the restored session is
          // expired, so getSession() refreshes it and fires TOKEN_REFRESHED *inside*
          // the lock. The deadlocked profile query left the profile null and every
          // subsequent data query hung — the bounty feed loaded forever and returning
          // users were forced back through onboarding.
          //
          // Scheduling the sync on a macrotask lets the current lock release first so
          // the profile queries run unobstructed. State that must stay in lock-step
          // with the event (session, isLoading re-arm, recovery/analytics below)
          // remains synchronous.
          setTimeout(() => {
            let sessionSyncTimeout: ReturnType<typeof setTimeout> | undefined;
            (async () => {
              try {
                await Promise.race([
                  authProfileService.setSession(session),
                  new Promise<void>(resolve => {
                    sessionSyncTimeout = setTimeout(resolve, 8_000);
                  }),
                ]);
                profileFetchCompletedRef.current = true;
              } catch (e) {
                // Profile service errors shouldn't block auth flow
                // These can occur when service is unavailable or during tests
                reportWarning('[AuthProvider] Profile service unavailable during session sync:', e);
                // Mark as completed even on error to avoid blocking
                profileFetchCompletedRef.current = true;
              } finally {
                if (sessionSyncTimeout) {
                  clearTimeout(sessionSyncTimeout);
                }
                // Explicitly clear loading now that profile fetch is complete (or timed
                // out). The profile subscription fires during setSession() while
                // profileFetchCompletedRef is still false, so it cannot clear loading
                // on its own. Forcing it here ensures we never get stuck in a loading
                // state waiting for a notification that won't come.
                if (isMountedRef.current) {
                  setIsLoading(false);
                }
              }
            })();
          }, 0);

          // Email verification gate: Check if email is verified
          const verified = Boolean(
            session?.user?.email_confirmed_at || session?.user?.confirmed_at
          );
          setIsEmailVerified(verified);

          // Schedule token refresh for new session
          if (_event === 'SIGNED_IN' || _event === 'TOKEN_REFRESHED') {
            if (isMountedRef.current) {
              scheduleTokenRefresh(session);
            }
            // Track user switches: if a different user signs in, clear the previous user's data.
            // Note: outgoingUserId is used as fallback in case previousUserIdRef was cleared
            // by a prior SIGNED_OUT event (which already ran its own cleanup).
            if (_event === 'SIGNED_IN' && incomingUserId) {
              const prevUser = previousUserIdRef.current ?? outgoingUserId;
              if (prevUser && prevUser !== incomingUserId) {
                void Promise.all([
                  clearBountyDraftForUser(prevUser),
                  clearWorkDraftsForUser(prevUser),
                  cachedDataService.clearAll(),
                ]).catch(e => {
                  reportError(
                    e,
                    '[AuthProvider] Data cleanup on user switch failed (non-critical)'
                  );
                });
              }
              previousUserIdRef.current = incomingUserId;
            }
          } else if (_event === 'PASSWORD_RECOVERY') {
            // User clicked a password reset link — flag recovery mode so the
            // app routes them to the update-password screen instead of the main app
            if (isMountedRef.current) {
              setIsPasswordRecovery(true);
            }
          } else if (_event === 'SIGNED_OUT') {
            // Clear refresh timer and recovery mode on sign out
            if (refreshTimerRef.current) {
              clearTimeout(refreshTimerRef.current);
              refreshTimerRef.current = null;
            }
            if (isMountedRef.current) {
              setIsPasswordRecovery(false);
              // A signed-out session can't be "interrupted": without this the
              // root gate stayed on "Connection interrupted" after gotrue
              // dropped a session whose refresh token was rejected.
              setIsAuthStale(false);
            }
            // Clear user-specific persisted data to prevent data leaks between users
            void Promise.all([
              clearBountyDraftForUser(outgoingUserId ?? undefined),
              clearWorkDraftsForUser(outgoingUserId),
              cachedDataService.clearAll(),
              // Unsent offline posts, messages and notification actions too.
              offlineQueueService.clearAll(),
            ]).catch(e => {
              reportError(e, '[AuthProvider] Data cleanup on sign-out failed (non-critical)');
            });
            // Belt-and-suspenders: wipe the project-scoped session key (and the
            // legacy shared key) from SecureStore and in-memory cache. The Supabase
            // client calls storage.removeItem on signOut, but this handles edge
            // cases such as sim data clears without a proper signOut.
            void clearAllSessionData(PROJECT_STORAGE_KEY).catch(e => {
              reportError(
                e,
                '[AuthProvider] Session storage cleanup on sign-out failed (non-critical)'
              );
            });
            previousUserIdRef.current = null;
          }

          // Track authentication events. Fire-and-forget: never await analytics
          // inside the auth-lock callback (see cross-user cleanup note above).
          // Route through Promise.resolve().then() so a synchronous throw or a
          // non-promise return can't break this lock-critical callback.
          if ((_event === 'SIGNED_IN' || _event === 'INITIAL_SESSION') && session?.user) {
            const authedUser = session.user;
            void Promise.resolve()
              .then(() => {
                const serviceability = getDeviceServiceabilityContext();
                return analyticsService.identifyUser(authedUser.id, {
                  email: authedUser.email,
                  ...serviceability,
                });
              })
              .catch(() => {});
            if (_event === 'SIGNED_IN') {
              void Promise.resolve()
                .then(() =>
                  analyticsService.trackEvent('user_logged_in', {
                    method: authedUser.app_metadata?.provider || 'email',
                  })
                )
                .catch(() => {});
            }
            try {
              const Sentry = getSentry?.();
              if (Sentry && typeof Sentry.setUser === 'function') {
                Sentry.setUser({
                  id: session.user.id,
                  email: session.user.email,
                });
              }
            } catch (e) {
              /* ignore */
            }
          } else if (_event === 'SIGNED_OUT') {
            // OPTIMIZATION: Run analytics cleanup in background (non-blocking)
            // User is already signed out, analytics tracking shouldn't delay the experience
            // Using void to explicitly indicate fire-and-forget behavior
            void Promise.all([
              analyticsService.trackEvent('user_logged_out'),
              analyticsService.reset(),
            ]).catch(e => {
              reportError(e, '[AuthProvider] Analytics cleanup failed (non-critical)');
            });
            // Sentry user clear is synchronous and fast
            try {
              const Sentry = getSentry?.();
              if (Sentry && typeof Sentry.setUser === 'function') {
                Sentry.setUser(null);
              }
            } catch (e) {
              /* ignore */
            }
          } else if (_event === 'USER_UPDATED' && session?.user) {
            // Password change via recovery flow triggers USER_UPDATED — clear the
            // recovery flag so the app no longer forces /auth/update-password.
            // Any USER_UPDATED event means the user has completed their intended action
            // and should be considered out of recovery mode. In the update-password screen
            // the user cannot trigger unrelated profile updates, so this is safe.
            if (isMountedRef.current) {
              setIsPasswordRecovery(false);
            }
            if (verified) {
              const verifiedUser = session.user;
              void Promise.resolve()
                .then(() =>
                  analyticsService.trackEvent('email_verified', {
                    userId: verifiedUser.id,
                  })
                )
                .catch(() => {});
            }
          } else if (_event === 'TOKEN_REFRESHED') {
            devLog('[AuthProvider] Token refreshed by Supabase');
          }
          // If deferred push registration was requested earlier, run it now.
          // Also run on INITIAL_SESSION to cover cold starts where the auth session
          // restores after notification permission/token retrieval already happened.
          if (_event === 'SIGNED_IN' || _event === 'INITIAL_SESSION') {
            const sessionForPush = session;
            // Deferred off the auth lock: AsyncStorage reads must not be awaited
            // inline in this callback (see cross-user cleanup note above).
            void (async () => {
              try {
                const deferred = await AsyncStorage.getItem(DEFERRED_PUSH_REGISTRATION_KEY);
                if (deferred && sessionForPush?.user) {
                  // Clear the flag and attempt registration (best-effort, fire-and-forget)
                  await AsyncStorage.removeItem(DEFERRED_PUSH_REGISTRATION_KEY);
                  void notificationService.requestPermissionsAndRegisterToken().catch(e => {
                    reportWarning('[AuthProvider] Deferred push registration failed:', e);
                  });
                }
              } catch (e) {
                // Non-fatal
                reportWarning('[AuthProvider] Error checking deferred push registration flag:', e);
              }
            })();
          }

          // Marketing install attribution — runs once per user, on the first
          // authenticated session after signup/login. INITIAL_SESSION covers
          // cold starts where the session is restored rather than created.
          //
          // Deferred off the auth lock and never awaited: the service persists
          // its own once-per-user record, swallows every failure, and resolves
          // (never rejects) so this can neither block nor break sign-in.
          if (_event === 'SIGNED_IN' || _event === 'INITIAL_SESSION') {
            const attributedUser = session?.user;
            const attributionToken = session?.access_token;
            if (attributedUser?.id && attributionToken) {
              void Promise.resolve()
                .then(() =>
                  performMarketingAttribution({
                    userId: attributedUser.id,
                    accessToken: attributionToken,
                  })
                )
                .catch(e => {
                  reportWarning('[AuthProvider] Marketing attribution failed (non-critical):', e);
                });
            }
          }

          logAuthLifecycleEvent({
            correlationId: eventCorrelationId,
            stage: 'auth-provider:onAuthStateChange',
            status: 'success',
            startedAt: eventStartedAt,
            finishedAt: new Date().toISOString(),
            elapsedMs: Date.now() - eventStartedAtMs,
            metadata: { event: _event },
            outcome: 'event_processed',
          });
        }
      );

      resolveSupabaseAuthSubscription(
        maybeSub,
        resolvedSubscription => {
          subscription = resolvedSubscription;
          if (cleanupRequested) {
            safeUnsubscribe(subscription);
          }
        },
        error => {
          reportError(error, '[AuthProvider] onAuthStateChange registration resolve failed:');
        }
      );
    } catch (e) {
      reportError(e, '[AuthProvider] onAuthStateChange registration failed:');
    }
    devLog('[AuthProvider] mounted');

    // AppState listener: restart Supabase token auto-refresh when the app
    // returns to the foreground. On React Native, JS timers are paused while
    // the app is backgrounded, so the built-in auto-refresh loop can miss its
    // window and leave the user with an expired token. Calling startAutoRefresh()
    // on foreground re-arms the loop (and immediately refreshes an expired token
    // if needed). Calling stopAutoRefresh() on background avoids unnecessary
    // network activity while the app is not visible.
    //
    // appStateOpInFlightRef / pendingAppStateRef are component-level refs so the
    // same instance is shared with the cleanup path and survives any re-renders.
    // When a state change arrives while an async operation is already in progress,
    // it is recorded as the pending state and applied immediately after the
    // in-flight operation completes (loop, not recursion).

    const handleAppStateChange = (nextState: AppStateStatus) => {
      devLog('[AuthProvider] AppState changed:', nextState);

      // If an operation is already in flight, record the latest desired state so
      // it is applied once the current operation finishes.
      if (appStateOpInFlightRef.current) {
        pendingAppStateRef.current = nextState;
        return;
      }

      // Drain the queue: process `nextState` then any state that arrived while
      // we were busy. This loop replaces recursion and is straightforward to
      // follow: each await keeps appStateOpInFlightRef true so arriving events
      // only update pendingAppStateRef instead of starting a second chain.
      const drain = async (state: AppStateStatus) => {
        appStateOpInFlightRef.current = true;
        let current: AppStateStatus = state;
        // eslint-disable-next-line no-constant-condition
        while (true) {
          try {
            if (current === 'active') {
              devLog('[AuthProvider] App foregrounded – restarting Supabase auto-refresh');
              try {
                await supabase.auth.startAutoRefresh();
              } catch (e) {
                reportWarning('[AuthProvider] startAutoRefresh failed on foreground:', e);
              }
            } else if (current === 'background' || current === 'inactive') {
              devLog('[AuthProvider] App backgrounded – stopping Supabase auto-refresh');
              try {
                await supabase.auth.stopAutoRefresh();
              } catch (e) {
                devLog('[AuthProvider] stopAutoRefresh failed (non-critical):', e);
              }
            }
          } finally {
            // Check for a state that arrived while we were awaiting.
            if (pendingAppStateRef.current !== null) {
              current = pendingAppStateRef.current;
              pendingAppStateRef.current = null;
              // continue the while loop with the new state
            } else {
              appStateOpInFlightRef.current = false;
              break;
            }
          }
        }
      };

      drain(nextState);
    };

    let appStateSubscription: { remove?: () => void } | null = null;
    try {
      if (AppState?.addEventListener) {
        appStateSubscription = AppState.addEventListener('change', handleAppStateChange);
      }
    } catch (e) {
      devLog(
        '[AuthProvider] AppState listener unavailable; skipping auto-refresh app-state hooks',
        e
      );
    }

    // Cleanup subscription and timer on unmount
    return () => {
      isMountedRef.current = false;
      cleanupRequested = true;
      safeUnsubscribe(subscription);
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      try {
        appStateSubscription?.remove?.();
      } catch (e) {
        // swallow AppState cleanup errors
        devLog('[AuthProvider] AppState cleanup failed (non-critical):', e);
      }
    };
  }, []);

  // Subscribe to profile updates from auth profile service
  useEffect(() => {
    const unsubscribe = authProfileService.subscribe(authProfile => {
      setProfile(authProfile);

      // Account-status enforcement (client-side gate; see
      // 20260726000000_enforce_account_status.sql). A suspended/banned
      // user's profile can surface here right after sign-in, on session
      // restore, or on a background token-refresh re-fetch — in every case,
      // force sign-out immediately and let the root auth gate route to the
      // matching informative screen instead of the normal app/onboarding
      // flow. Guarded by accountBlockHandledRef so repeated notifications of
      // the same blocked status (cache-then-fresh) don't call signOut twice.
      const status = authProfile?.account_status;
      if ((status === 'banned' || status === 'suspended') && !accountBlockHandledRef.current) {
        accountBlockHandledRef.current = true;
        setAccountBlockedReason(status);
        // Marked intentional so the "Session expired" prompt doesn't cover
        // (and navigate away from) the banned/suspended screen, and removed
        // locally even if the server can't be reached. Never throws.
        void signOutOnThisDevice({ scope: 'global' });
      } else if (status === 'active') {
        accountBlockHandledRef.current = false;
      }

      // Only set isLoading to false once the startup session restore has
      // finished (fetchSession clears isInitializingRef in its finally), and then if:
      // 1. No session exists (e.g. after sign-out), OR
      // 2. Profile fetch has completed (after setSession finishes)
      //
      // subscribe() calls this listener synchronously with a null profile on
      // mount, before getSession() has read the persisted session. Treating
      // that as "no session" cleared isLoading with session still undefined,
      // so useAppBootstrap resolved to unauthenticated and a signed-in user saw
      // the sign-in form flash before the restore landed them on the feed.
      const currentSessionId = sessionIdRef.current;
      const shouldSetLoadingFalse =
        !isInitializingRef.current && (!currentSessionId || profileFetchCompletedRef.current);

      // Only log profile updates in development and only when the username changes
      try {
        const username = authProfile?.username ?? null;
        if (__DEV__flag && lastProfileLogRef.current !== username) {
          lastProfileLogRef.current = username;
          if (shouldSetLoadingFalse) {
            devLog('[AuthProvider] Profile update received, setting isLoading to false:', {
              hasSession: Boolean(currentSessionId),
              hasProfile: Boolean(authProfile),
              username,
            });
          } else {
            devLog('[AuthProvider] Profile update received but waiting for fetch to complete');
          }
        }
      } catch (e) {
        // swallow logging errors
      }

      if (shouldSetLoadingFalse) {
        setIsLoading(false);
      }

      // Email verification gate: Also check profile for email_verified flag (some profile shapes include this field)
      if (
        authProfile &&
        ('email_verified' in authProfile || (authProfile as any).email_verified !== undefined)
      ) {
        setIsEmailVerified((authProfile as any).email_verified);
      }
    });

    // Safety timeout: ensure isLoading is cleared after max 10 seconds
    // This prevents perpetual skeleton screens if profile fetch hangs
    // Use setState with callback to access current value, avoiding stale closure
    //
    // While the startup session restore is still running, defer instead:
    // getSession() is allowed AUTH_RETRY_CONFIG.AUTH_TIMEOUT (15s) and then
    // falls back to the persisted session, so clearing at 10s would route a
    // signed-in user to the sign-in form on a slow network, only for the
    // fallback to land them on the feed moments later. fetchSession always
    // clears isLoading itself; the hard ceiling only guards against a hang.
    const SAFETY_TIMEOUT_MS = 10_000;
    const SAFETY_TIMEOUT_HARD_CEILING_MS = 45_000;
    const safetyStartedAt = Date.now();
    let safetyTimeout: ReturnType<typeof setTimeout>;
    const runSafetyCheck = () => {
      if (!isMountedRef.current) return;
      if (
        isInitializingRef.current &&
        Date.now() - safetyStartedAt < SAFETY_TIMEOUT_HARD_CEILING_MS
      ) {
        safetyTimeout = setTimeout(runSafetyCheck, 5_000);
        return;
      }
      setIsLoading(currentLoading => {
        if (currentLoading) {
          reportWarning('[AuthProvider] Safety timeout: forcing isLoading = false');
          return false;
        }
        return currentLoading;
      });
    };
    safetyTimeout = setTimeout(runSafetyCheck, SAFETY_TIMEOUT_MS);

    return () => {
      unsubscribe();
      clearTimeout(safetyTimeout);
    };
  }, []);

  // Memoized so consumers (35+ screens/components) only re-render when a
  // value they actually read changes, instead of on every AuthProvider
  // render (timers, subscriptions, and profile updates fire frequently).
  // attemptRefresh has a stable identity via useCallback above, so it no
  // longer busts this memo on every render either.
  const clearAccountBlockedReason = useCallback(() => {
    accountBlockHandledRef.current = false;
    setAccountBlockedReason(null);
  }, []);

  // Explicit recovery-mode entry/exit for app/auth/callback.tsx and
  // app/auth/update-password.tsx. See the comment on these fields in
  // hooks/use-auth-context.tsx for why the PASSWORD_RECOVERY event is not
  // usable in this client. The PASSWORD_RECOVERY branch in the listener above
  // is left in place so the flag is still set if `detectSessionInUrl` is ever
  // turned on for web.
  const beginPasswordRecovery = useCallback(() => {
    setIsPasswordRecovery(true);
  }, []);

  const endPasswordRecovery = useCallback(() => {
    setIsPasswordRecovery(false);
  }, []);

  const value = useMemo(
    () => ({
      session,
      isLoading,
      profile,
      isLoggedIn: Boolean(session),
      isEmailVerified,
      isPasswordRecovery,
      beginPasswordRecovery,
      endPasswordRecovery,
      isAuthStale,
      attemptRefresh,
      accountBlockedReason,
      clearAccountBlockedReason,
      environmentError,
    }),
    [
      session,
      isLoading,
      profile,
      isEmailVerified,
      isPasswordRecovery,
      beginPasswordRecovery,
      endPasswordRecovery,
      isAuthStale,
      attemptRefresh,
      accountBlockedReason,
      clearAccountBlockedReason,
      environmentError,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);
