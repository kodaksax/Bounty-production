import { type Href, usePathname, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Alert } from 'react-native';
import { MFA_CHALLENGE_ROUTE, useMfaChallengeRequired } from '../lib/auth/mfa-gate';
import { safeCleanup } from '../lib/utils/lifecycle';
import {
    checkSessionExpiration,
    onSessionExpiration,
    setupAuthStateListener,
    startSessionMonitoring,
    type SessionState,
} from '../lib/utils/session-handler';

/**
 * Hook to monitor session expiration and handle auto-logout
 */
type SessionMonitorOptions = {
  enabled?: boolean;
};

const createDefaultState = (): SessionState => ({
  isExpired: false,
  expiresAt: null,
  needsRefresh: false,
  hasSession: false,
});

export function useSessionMonitor(options: SessionMonitorOptions = {}) {
  const { enabled = true } = options;
  const router = useRouter();
  const [sessionState, setSessionState] = useState<SessionState>(createDefaultState);

  useEffect(() => {
    if (!enabled) {
      setSessionState(createDefaultState());
      return;
    }

    let hasAlertShown = false;
    let isActive = true;

    // Check session state immediately
    checkSessionExpiration()
      .then(state => {
        if (isActive) {
          setSessionState(state);
        }
      })
      .catch(error => {
        if (__DEV__) {
          console.warn('[useSessionMonitor] initial session check failed:', error);
        }
      });

    // Set up session expiration callback
    const unsubscribeExpiration = onSessionExpiration(() => {
      if (hasAlertShown) {
        return;
      }

      hasAlertShown = true;

      Alert.alert(
        'Session Expired',
        'Your session has expired. Please sign in again to continue.',
        [
          {
            text: 'Sign In',
            onPress: () => {
              hasAlertShown = false;
              router.replace('/auth/sign-in-form');
            },
          },
        ],
        { cancelable: false }
      );
    });

    // Start monitoring
    const stopMonitoring = startSessionMonitoring();

    // Set up auth state listener
    const unsubscribeAuthState = setupAuthStateListener();

    // Cleanup
    return () => {
      isActive = false;
      safeCleanup(unsubscribeExpiration);
      safeCleanup(stopMonitoring);
      safeCleanup(unsubscribeAuthState);
    };
    // router is intentionally excluded from deps: it is used only inside the
    // onSessionExpiration callback which fires asynchronously on session expiry.
    // Session expiry is a terminal state (the app signs the user out), so a
    // stale router reference is acceptable — the only navigation performed is
    // router.replace('/auth/sign-in-form'), which does not depend on current
    // route state. Including router would restart all monitors (timers, Supabase
    // listeners) on every render where router returns a new object reference.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  // Two-factor gate (lib/auth/mfa-gate.ts): while the signed-in session still
  // has to pass the challenge, any app screen it reaches (a cold-start deep
  // link, a social sign-in that navigated straight in, a refresh that newly
  // lists a factor) is replaced by the challenge. "/" routes there itself, and
  // the /auth screens hold no app content.
  const mfaChallengeRequired = useMfaChallengeRequired();
  const pathname = usePathname();
  useEffect(() => {
    if (!enabled || !mfaChallengeRequired) return;
    if (!pathname || pathname === '/' || pathname.startsWith('/auth/')) return;
    router.replace(MFA_CHALLENGE_ROUTE as Href);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, mfaChallengeRequired, pathname]);

  return sessionState;
}
