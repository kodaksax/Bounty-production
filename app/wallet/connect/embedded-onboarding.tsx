/**
 * Stripe Connect onboarding screen (mobile-native in-app flow).
 *
 * Apple's ASWebAuthenticationSession (iOS) and Android's Chrome Custom Tabs
 * are the platform-sanctioned way to present a third-party onboarding /
 * authentication flow without taking the user out of the app:
 *
 *   - They render over the app and dismiss back to it automatically when
 *     the hosted flow redirects to a registered deep link / universal link.
 *   - They share the system's browser engine (WKWebView on iOS, Chrome on
 *     Android), so every page feature Stripe relies on works — including
 *     `window.open`, cross-origin `postMessage`, storage for `m.stripe.network`,
 *     Stripe Identity document capture, Apple/Google autofill, and SMS
 *     one-time-code autofill. These are the exact invariants that break
 *     inside a nested `react-native-webview`.
 *   - Both Apple and Google explicitly treat these as "in-app" presentations
 *     for App Store / Play review purposes.
 *
 * We combine that with Stripe's hosted Express Account Link (the
 * `POST /connect/create-account-link` edge route we already ship), whose
 * `return_url` is our universal link `https://bountyfinder.app/wallet/connect/return`.
 * Stripe redirects to it on completion, the OS auto-dismisses the session,
 * and we refresh onboarding state via `/connect/verify-onboarding` — the
 * `account.updated` webhook remains authoritative.
 *
 * Once status is reconciled, we show an explicit outcome screen (success /
 * pending / action-required / cancelled / couldn't-verify) via
 * ConnectOnboardingResult and wait for the user to acknowledge it before
 * dismissing — rather than silently popping the stack the instant the
 * "Finalizing…" spinner finishes, which gave no feedback either way.
 *
 * The screen is reached via `router.push('/wallet/connect/embedded-onboarding')`
 * from `ConnectOnboardingButton`, the withdraw flows, etc. — keeping the
 * route stable so existing callers don't change. Because it's a plain stack
 * push, `router.back()` on dismissal always returns the user to whichever
 * screen launched onboarding (Wallet, Withdraw, Settings, …) with the
 * navigation stack otherwise untouched.
 */

import { MaterialIcons } from '@expo/vector-icons';
import { type Href, Stack, useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Alert,
    Animated,
    AppState,
    BackHandler,
    StyleSheet,
    Text,
    TouchableOpacity,
    View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import {
    ConnectOnboardingResult,
    type ConnectOnboardingOutcome,
} from '../../../components/ui/connect-onboarding-result';
import { useFadeAnimation } from '../../../hooks/use-accessible-animation';
import { useAuthContext } from '../../../hooks/use-auth-context';
import { usePayoutMethods } from '../../../hooks/use-payout-methods';
import { API_BASE_URL } from '../../../lib/config/api';
import { CONNECT_REFRESH_URL, CONNECT_RETURN_URL } from '../../../lib/config/app';
import { momentsService } from '../../../lib/moments/momentsService';
import { analyticsService } from '../../../lib/services/analytics-service';
import { authProfileService } from '../../../lib/services/auth-profile-service';
import { supabase } from '../../../lib/supabase';
import { useAppThemeContext } from '../../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../../lib/themes/types';
import { useWallet } from '../../../lib/wallet-context';
import { withAlpha } from '../../../lib/utils';

type Phase = 'starting' | 'in_browser' | 'finalizing' | 'result' | 'error';
type BrowserResultType = 'success' | 'cancel' | 'dismiss' | 'opened' | 'locked' | null;

interface VerifyOnboardingResponse {
  onboarded?: boolean;
  chargesEnabled?: boolean;
  payoutsEnabled?: boolean;
  detailsSubmitted?: boolean;
  requirementsCurrentlyDue?: string[];
  disabledReason?: string | null;
}

// Stripe's own truth always wins over the browser result. Fully onboarded
// accounts (e.g. a webhook landed between sessions) show success, and
// submitted details show pending / action-required even when the browser
// reports a cancel. iOS's auth session never catches the https universal
// link return, so it reports cancel/dismiss after a real submission too.
function deriveOutcome(args: {
  browserResultType: BrowserResultType;
  onboarded: boolean;
  detailsSubmitted: boolean;
  currentlyDue: string[];
}): ConnectOnboardingOutcome {
  if (args.onboarded) return 'success';
  if (args.detailsSubmitted) return args.currentlyDue.length > 0 ? 'action_required' : 'pending';
  if (args.browserResultType !== 'success') return 'cancelled';
  return 'action_required';
}

const VERIFY_TIMEOUT_MS = 15000;
// How long a failed browser launch waits for the app to become active
// before the single retry.
const APP_ACTIVE_WAIT_MS = 3000;
const OPEN_AUTH_SESSION_FAILED_MESSAGE =
  "We couldn't open Stripe's secure browser. Keep the app open and tap Try again.";

// ASWebAuthenticationSession cannot start while the app is not in the
// foreground (e.g. during the first launch transition), so wait for 'active'.
function waitForAppActive(timeoutMs: number): Promise<void> {
  if (AppState.currentState === 'active') return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timeoutId);
      sub.remove();
      resolve();
    };
    const sub = AppState.addEventListener('change', state => {
      if (state === 'active') done();
    });
    const timeoutId = setTimeout(done, timeoutMs);
  });
}

export default function ConnectOnboardingScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { session, profile, isLoading: authLoading } = useAuthContext();
  // Optional entry params, set by the onboarding payout step
  // (app/onboarding/payouts.tsx). Every other caller pushes this route bare,
  // so all of them must stay optional.
  //   country  — ISO alpha-2 chosen before entering; only affects a NEW
  //              Express account, Stripe ignores it for an existing one.
  //   source   — entry surface, for analytics attribution.
  //   returnTo — where to go on dismissal INSTEAD of popping the stack. In a
  //              signup funnel, popping returns to the step that pushed us and
  //              strands the user there; replacing continues the funnel.
  const params = useLocalSearchParams<{
    country?: string;
    returnTo?: string;
    source?: string;
    replacementId?: string;
    hasExistingAccount?: string;
  }>();
  const entryCountry = typeof params.country === 'string' ? params.country : undefined;
  const replacementId = typeof params.replacementId === 'string' ? params.replacementId : undefined;
  const accountPresenceFromRoute =
    params.hasExistingAccount === 'true'
      ? true
      : params.hasExistingAccount === 'false'
        ? false
        : null;
  const hasExistingAccount =
    accountPresenceFromRoute === true || profile?.stripe_connect_account_linked === true;
  const canOfferAccountReplacement =
    hasExistingAccount ||
    (accountPresenceFromRoute === null && profile?.stripe_connect_account_linked !== false);
  const returnTo = typeof params.returnTo === 'string' && params.returnTo ? params.returnTo : undefined;
  const { prepareAccountReplacement } = usePayoutMethods();
  const { theme } = useAppThemeContext();
  const { refreshFromApi } = useWallet();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const { fadeOut, style: fadeStyle } = useFadeAnimation(1);

  const [phase, setPhase] = useState<Phase>('starting');
  const [error, setError] = useState<string | null>(null);
  // Whether the current error can be recovered by pressing "Try again". A
  // broken platform credential cannot, so retrying only reproduces it — we hide
  // the retry button in that case (see launchOnboarding).
  const [canRetry, setCanRetry] = useState(true);
  const [outcome, setOutcome] = useState<ConnectOnboardingOutcome | null>(null);
  const [requirementsCurrentlyDue, setRequirementsCurrentlyDue] = useState<string[]>([]);
  const [disabledReason, setDisabledReason] = useState<string | null>(null);
  const [isReplacingAccount, setIsReplacingAccount] = useState(false);
  const replacingAccountRef = useRef(false);
  const replacementHandoffRef = useRef(false);
  const isScreenFocusedRef = useRef(true);

  // Guard against React strict-mode / re-focus double-invocations.
  const launchedRef = useRef(false);
  // Prevents overlapping verify-onboarding calls (e.g. a manual Retry
  // pressed while the auto-triggered check is still in flight).
  const verifyingRef = useRef(false);
  // Remembers the last browser session result so a manual "Retry" (which
  // doesn't reopen the browser) still derives the outcome consistently.
  const lastBrowserResultRef = useRef<BrowserResultType>(null);

  // Best-effort refresh of everything the completion state can affect —
  // wallet balance/transactions and the cached auth profile. Callers start it
  // in the background; it never gates the outcome screen.
  const refreshAncillaryState = useCallback(
    async (token: string) => {
      await Promise.allSettled([refreshFromApi(token), authProfileService.refreshProfile()]);
    },
    [refreshFromApi]
  );

  const verifyOnboardingStatus = useCallback(
    async (browserResultType: BrowserResultType, finalizeStartedAt = Date.now()) => {
      if (verifyingRef.current) return;
      verifyingRef.current = true;
      lastBrowserResultRef.current = browserResultType;

      // Emits the single terminal-outcome event for this attempt. Best-effort,
      // like every other analytics call on this screen.
      const trackOutcome = async (
        outcomeValue: ConnectOnboardingOutcome,
        detail?: Record<string, unknown>
      ) => {
        try {
          await analyticsService.trackEvent('identity_onboarding_outcome', {
            source: 'stripe_connect_onboarding',
            outcome: outcomeValue,
            browserResult: browserResultType ?? 'opened',
            finalizeMs: Date.now() - finalizeStartedAt,
            ...detail,
          });
        } catch {
          /* analytics is best-effort */
        }
      };

      const token = session?.access_token;
      if (!token) {
        verifyingRef.current = false;
        setOutcome('verify_error');
        setPhase('result');
        await trackOutcome('verify_error', { reason: 'no_session' });
        return;
      }

      setPhase('finalizing');
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);

      // The outcome comes from verify-onboarding alone. The ancillary refresh
      // has no time limit, so it must not hold the "Finalizing…" screen.
      void refreshAncillaryState(token);

      try {
        const verifyRes = await fetch(`${API_BASE_URL}/connect/verify-onboarding`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          signal: controller.signal,
        });

        if (!verifyRes.ok) {
          throw new Error('verify-onboarding request failed');
        }

        const body = (await verifyRes.json()) as VerifyOnboardingResponse;

        if (body?.onboarded) {
          try {
            await analyticsService.trackEvent('identity_verified', {
              source: 'stripe_connect_onboarding',
              chargesEnabled: !!body.chargesEnabled,
              payoutsEnabled: !!body.payoutsEnabled,
            });
          } catch {
            /* analytics is best-effort */
          }
        }

        const currentlyDue = body.requirementsCurrentlyDue ?? [];
        setRequirementsCurrentlyDue(currentlyDue);
        setDisabledReason(body.disabledReason ?? null);
        if (!body.onboarded && session?.user?.id) {
          momentsService
            .enqueue(session.user.id, 'stripe_connect_onboarding')
            .catch(err => console.warn('[connect-onboarding] moments enqueue failed', err));
        }
        const derivedOutcome = deriveOutcome({
          browserResultType,
          onboarded: !!body.onboarded,
          detailsSubmitted: !!body.detailsSubmitted,
          currentlyDue,
        });
        setOutcome(derivedOutcome);
        await trackOutcome(derivedOutcome, {
          chargesEnabled: !!body.chargesEnabled,
          payoutsEnabled: !!body.payoutsEnabled,
          detailsSubmitted: !!body.detailsSubmitted,
          requirementsCurrentlyDueCount: currentlyDue.length,
          disabledReason: body.disabledReason ?? null,
        });
      } catch (err) {
        console.warn('[connect-onboarding] verify-onboarding failed', err);
        setOutcome('verify_error');
        await trackOutcome('verify_error', { reason: 'verify_request_failed' });
      } finally {
        clearTimeout(timeoutId);
        verifyingRef.current = false;
        setPhase('result');
      }
    },
    [session?.access_token, refreshAncillaryState]
  );

  const launchOnboarding = useCallback(async () => {
    const token = session?.access_token;
    if (!token) {
      setError('You must be signed in to set up payouts.');
      setCanRetry(false);
      setPhase('error');
      // This pre-launch bail-out happens before identity_onboarding_started, so
      // without this event the failed attempt would leave no signal at all.
      try {
        await analyticsService.trackEvent('identity_onboarding_outcome', {
          source: 'stripe_connect_onboarding',
          outcome: 'verify_error',
          browserResult: lastBrowserResultRef.current ?? 'opened',
          reason: 'no_session',
        });
      } catch {
        /* analytics is best-effort */
      }
      return;
    }

    let launchFailureReason = 'launch_failed';
    // Assume recoverable until an error says otherwise; the server sets this
    // via the `retryable` field on a create-account-link failure.
    let launchRetryable = true;

    try {
      setError(null);
      setCanRetry(true);
      setPhase('starting');

      try {
        await analyticsService.trackEvent('identity_onboarding_started', {
          source: 'stripe_connect_onboarding',
          ...(params.source ? { entrySurface: params.source } : {}),
          ...(entryCountry ? { country: entryCountry } : {}),
        });
      } catch {
        /* analytics is best-effort */
      }

      // 1. Ask our edge function for a fresh, short-lived Stripe Account Link.
      const linkRes = await fetch(`${API_BASE_URL}/connect/${replacementId ? 'replace-account' : 'create-account-link'}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...(replacementId ? { replacementId } : {}),
          type: 'account_onboarding',
          returnUrl: CONNECT_RETURN_URL,
          refreshUrl: CONNECT_REFRESH_URL,
          ...(entryCountry ? { country: entryCountry } : {}),
        }),
      });

      if (!linkRes.ok) {
        launchFailureReason = 'create_account_link_failed';
        let message = `Couldn't start Stripe onboarding (${linkRes.status}).`;
        try {
          const body = (await linkRes.json()) as { error?: string; retryable?: boolean };
          if (body?.error) message = body.error;
          if (typeof body?.retryable === 'boolean') launchRetryable = body.retryable;
        } catch {
          /* non-JSON error body — keep the default message */
        }
        throw new Error(message);
      }

      const { url } = (await linkRes.json()) as { url?: string };
      if (!url || typeof url !== 'string') {
        launchFailureReason = 'missing_account_link_url';
        throw new Error("Stripe didn't return an onboarding URL. Please try again.");
      }
      if (replacementId) void refreshAncillaryState(token).catch(() => {});

      // 2. Present the hosted onboarding in an ASWebAuthenticationSession /
      //    Chrome Custom Tab. The OS dismisses automatically when Stripe
      //    redirects to our universal link.
      setPhase('in_browser');
      const openAuthSession = () =>
        WebBrowser.openAuthSessionAsync(url, CONNECT_RETURN_URL, {
          // Sharing cookies gives users a smoother flow if they've already
          // authenticated with Stripe or their bank in Safari/Chrome.
          preferEphemeralSession: !!replacementId,
        });
      let result;
      try {
        result = await openAuthSession();
      } catch (firstErr) {
        console.warn('[connect-onboarding] auth session failed to open, retrying', firstErr);
        await waitForAppActive(APP_ACTIVE_WAIT_MS);
        try {
          result = await openAuthSession();
        } catch (err) {
          console.warn('[connect-onboarding] auth session retry failed', err);
          launchFailureReason = 'open_auth_session_failed';
          throw new Error(OPEN_AUTH_SESSION_FAILED_MESSAGE);
        }
      }
      const browserReturnedAt = Date.now();
      if (replacementId && (result.type === 'locked' || result.type === 'opened')) {
        throw new Error('The secure browser could not start. Close any other browser session and try again. Your new account setup can be resumed safely.');
      }

      // Track the funnel step regardless of final verification outcome —
      // reaching the return URL means the user submitted identity/KYC info.
      const userId = session?.user?.id;
      if (userId && result.type === 'success') {
        try {
          await analyticsService.trackEvent('identity_submitted', {
            source: 'stripe_connect_onboarding',
          });
        } catch {
          /* analytics is best-effort */
        }
        try {
          if (!replacementId) await supabase
            .from('profiles')
            .update({ stripe_connect_onboarding_complete: true })
            .eq('id', userId);
        } catch (err) {
          console.warn('[connect-onboarding] optimistic update failed', err);
        }
      }

      // 3. Regardless of whether the user completed or cancelled, reconcile
      //    state with Stripe. The webhook is authoritative but this gives
      //    the UI an immediate, correct answer.
      await verifyOnboardingStatus(result.type, browserReturnedAt);
    } catch (err) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : 'Something went wrong starting Stripe onboarding. Please try again.';
      console.warn('[connect-onboarding] launch failed', err);
      try {
        await analyticsService.trackEvent('identity_onboarding_outcome', {
          source: 'stripe_connect_onboarding',
          outcome: 'verify_error',
          browserResult: lastBrowserResultRef.current ?? 'opened',
          reason: launchFailureReason,
        });
      } catch {
        /* analytics is best-effort */
      }
      setError(message);
      setCanRetry(launchRetryable);
      setPhase('error');
    }
  }, [entryCountry, params.source, replacementId, refreshAncillaryState, session?.access_token, session?.user?.id, verifyOnboardingStatus]);

  useEffect(() => {
    if (authLoading) return;
    if (launchedRef.current) return;
    launchedRef.current = true;
    launchOnboarding();
  }, [authLoading, launchOnboarding]);

  const handleRetry = useCallback(() => {
    launchOnboarding();
  }, [launchOnboarding]);

  const handleReplaceAccount = useCallback(() => {
    if (replacingAccountRef.current) return;
    Alert.alert(
      'Replace your Stripe Express account?',
      'This creates a NEW Stripe payout account and requires identity and payout setup again. It does not change your bank account. Your old account, wallet balance, and transaction history are preserved; no funds are moved. Replacement is blocked while funds, payouts, or financial operations are unresolved.',
      [
        { text: 'Keep current account', style: 'cancel' },
        {
          text: 'Create new account',
          style: 'destructive',
          onPress: async () => {
            if (replacingAccountRef.current) return;
            replacingAccountRef.current = true;
            setIsReplacingAccount(true);
            try {
              const result = await prepareAccountReplacement(entryCountry);
              if (!result.ok) {
                Alert.alert('Could not replace account', result.error);
                return;
              }
              if (!isScreenFocusedRef.current) return;
              launchedRef.current = false;
              replacementHandoffRef.current = true;
              router.replace({
                pathname: '/wallet/connect/embedded-onboarding',
                params: {
                  replacementId: result.replacementId,
                  source: 'account_replacement',
                  ...(entryCountry ? { country: entryCountry } : {}),
                },
              } as Href);
            } finally {
              replacingAccountRef.current = false;
              setIsReplacingAccount(false);
            }
          },
        },
      ]
    );
  }, [entryCountry, prepareAccountReplacement, router]);

  const handleRetryVerify = useCallback(() => {
    verifyOnboardingStatus(lastBrowserResultRef.current);
  }, [verifyOnboardingStatus]);

  // Single dismissal path for every "leave this screen" action (X button,
  // Done, Go to Wallet, Maybe Later, the pre-launch error's Back to wallet).
  // Fades the content out first so the pop doesn't feel abrupt, then pops
  // the stack — which naturally returns to whatever screen launched
  // onboarding, with no route reset needed.
  const dismiss = useCallback(async () => {
    if (replacingAccountRef.current) return;
    // fadeOut already collapses to an instant, 0-duration transition when
    // the user has Reduce Motion enabled (see useAccessibleAnimation).
    await fadeOut(180);
    if (returnTo) {
      // replace, not push: the funnel step that sent us here shouldn't sit
      // under the next one in the back stack.
      router.replace(returnTo as Href);
      return;
    }
    router.back();
  }, [fadeOut, returnTo, router]);

  useEffect(
    () =>
      navigation.addListener('beforeRemove', event => {
        if (replacingAccountRef.current && !replacementHandoffRef.current) {
          event.preventDefault();
        }
      }),
    [navigation]
  );

  useEffect(() => {
    isScreenFocusedRef.current = navigation.isFocused();
    const unsubscribeFocus = navigation.addListener('focus', () => {
      isScreenFocusedRef.current = true;
    });
    const unsubscribeBlur = navigation.addListener('blur', () => {
      isScreenFocusedRef.current = false;
    });
    return () => {
      isScreenFocusedRef.current = false;
      unsubscribeFocus();
      unsubscribeBlur();
    };
  }, [navigation]);

  // With returnTo set, dismiss() is the only correct way out: a raw pop would
  // land back on the step that pushed us (and leave its busy flag set). The
  // iOS swipe is disabled via gestureEnabled on <Stack.Screen> below; Android
  // hardware back is routed through dismiss() here.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (replacingAccountRef.current) return true;
      if (returnTo) {
        dismiss();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [dismiss, returnTo]);

  // Rendered in every branch so the gesture lock holds from the first frame.
  const screenOptions = (
    <Stack.Screen
      options={{
        headerShown: false,
        animation: 'slide_from_bottom',
        gestureEnabled: !returnTo && !isReplacingAccount,
      }}
    />
  );

  if (authLoading) {
    return (
      <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
        {screenOptions}
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={theme.primary} />
        </View>
      </SafeAreaView>
    );
  }

  if (!session?.access_token) {
    return (
      <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
        {screenOptions}
        <View style={styles.centered}>
          <Text style={styles.errorTitle}>Please sign in</Text>
          <Text style={styles.muted}>You must be signed in to set up payouts.</Text>
          <TouchableOpacity accessibilityRole="button" style={styles.secondaryBtn} onPress={dismiss} disabled={isReplacingAccount}>
            <Text style={styles.secondaryBtnText}>Go back</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  // In the signup funnel there is no wallet to go "back" to yet, so the exit
  // label has to match where dismiss() actually lands (see returnTo above).
  const exitLabel = returnTo ? 'Continue' : 'Back to wallet';

  const title =
    phase === 'error'
      ? 'Onboarding unavailable'
      : phase === 'finalizing'
        ? 'Finalizing…'
        : phase === 'in_browser'
          ? 'Complete onboarding'
          : 'Set up payouts';

  const message =
    phase === 'error'
      ? (error ?? 'Something went wrong starting Stripe onboarding. Please try again.')
      : phase === 'finalizing'
        ? "We're refreshing your account status. This takes a moment."
        : phase === 'in_browser'
          ? "Complete the Stripe onboarding in the secure browser window. You'll return here automatically when you're done."
          : "Opening Stripe's secure onboarding…";

  return (
    // The surface-coloured header meets the top edge and pads itself, so its
    // colour (not the page's) runs under the status bar.
    <SafeAreaView style={styles.container} edges={['bottom']}>
      {screenOptions}
      <Animated.View style={[styles.flexFill, fadeStyle]}>
        <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
          <TouchableOpacity
            onPress={dismiss}
            disabled={isReplacingAccount}
            accessibilityRole="button"
            accessibilityLabel="Close"
            accessibilityState={{ disabled: isReplacingAccount }}
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
            style={styles.closeBtn}
          >
            <MaterialIcons name="close" size={24} color={theme.text} />
          </TouchableOpacity>
          <Text style={styles.headerTitle}>Set up payouts</Text>
          <View style={{ width: 24 }} />
        </View>

        {phase === 'result' && outcome ? (
          <ConnectOnboardingResult
            outcome={outcome}
            currentlyDue={requirementsCurrentlyDue}
            disabledReason={disabledReason}
            onDone={dismiss}
            onGoToWallet={dismiss}
            onContinueVerification={handleRetry}
            onContinueSetup={handleRetry}
            onMaybeLater={dismiss}
            onRetryVerify={handleRetryVerify}
          />
        ) : (
          <View style={styles.body}>
            {phase === 'error' ? (
              <View style={styles.iconBadgeError}>
                <MaterialIcons name="error-outline" size={40} color={theme.errorText} />
              </View>
            ) : (
              <ActivityIndicator size="large" color={theme.primary} />
            )}
            <Text style={styles.title}>{title}</Text>
            <Text style={styles.message}>{message}</Text>

            {phase === 'error' ? (
              canRetry ? (
                <>
                  <TouchableOpacity accessibilityRole="button" style={styles.primaryBtn} onPress={handleRetry} disabled={isReplacingAccount}>
                    <MaterialIcons name="refresh" size={20} color="#ffffff" />
                    <Text style={styles.primaryBtnText}>Try again</Text>
                  </TouchableOpacity>
                  {canOfferAccountReplacement && !replacementId && (
                    <TouchableOpacity
                      style={styles.secondaryBtn}
                      onPress={handleReplaceAccount}
                      disabled={isReplacingAccount}
                      accessibilityRole="button"
                      accessibilityLabel="Replace Stripe account"
                      accessibilityState={{ disabled: isReplacingAccount }}
                    >
                      {isReplacingAccount ? (
                        <ActivityIndicator size="small" color={theme.primary} />
                      ) : (
                        <Text style={styles.secondaryBtnText}>Replace Stripe Account</Text>
                      )}
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity accessibilityRole="button" style={styles.secondaryBtn} onPress={dismiss}>
                    <Text style={styles.secondaryBtnText}>{exitLabel}</Text>
                  </TouchableOpacity>
                </>
              ) : (
                // Non-retryable failure (e.g. a platform credential problem):
                // retrying reproduces it instantly, so offer only the exit.
                <TouchableOpacity accessibilityRole="button" style={styles.primaryBtn} onPress={dismiss} disabled={isReplacingAccount}>
                  <Text style={styles.primaryBtnText}>{exitLabel}</Text>
                </TouchableOpacity>
              )
            ) : null}
          </View>
        )}
      </Animated.View>
    </SafeAreaView>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: t.background },
    flexFill: { flex: 1 },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingVertical: 12,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: t.border,
      backgroundColor: t.surface,
    },
    headerTitle: { color: t.text, fontSize: 17, fontWeight: '600' },
    closeBtn: { padding: 4 },
    body: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 24,
    },
    title: {
      marginTop: 20,
      fontSize: 20,
      fontWeight: '700',
      color: t.text,
      textAlign: 'center',
    },
    message: {
      marginTop: 8,
      fontSize: 14,
      lineHeight: 20,
      color: t.textSecondary,
      textAlign: 'center',
      maxWidth: 320,
    },
    iconBadgeError: {
      width: 80,
      height: 80,
      borderRadius: 40,
      backgroundColor: withAlpha(t.error, 0.15),
      alignItems: 'center',
      justifyContent: 'center',
    },
    primaryBtn: {
      marginTop: 24,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: t.primary,
      paddingVertical: 12,
      paddingHorizontal: 28,
      borderRadius: 999,
    },
    primaryBtnText: { color: '#ffffff', fontSize: 16, fontWeight: '700' },
    secondaryBtn: {
      marginTop: 12,
      paddingVertical: 10,
      paddingHorizontal: 20,
    },
    secondaryBtnText: { color: t.textSecondary, fontSize: 14, fontWeight: '500' },
    centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
    errorTitle: { color: t.text, fontSize: 18, fontWeight: '600' },
    muted: { color: t.textSecondary, marginTop: 8, fontSize: 14, textAlign: 'center' },
  });
}
