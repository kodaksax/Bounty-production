'use client';
import { MaterialIcons } from '@expo/vector-icons';
import { ValidationMessage } from 'app/components/ValidationMessage';
import * as AppleAuthentication from 'expo-apple-authentication';
import { ResponseType } from 'expo-auth-session';
import { useIdTokenAuthRequest } from 'expo-auth-session/providers/google';
import { Image } from 'expo-image';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Keyboard,
    KeyboardAvoidingView,
    Platform,
    Pressable,
    ScrollView,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorBanner } from '../../components/error-banner';
import { AnimatedScreen } from '../../components/ui/animated-screen';
import { Button } from '../../components/ui/button';
import { CaptchaChallenge } from '../../components/ui/captcha-challenge';
import { GoogleLogo } from '../../components/ui/google-logo';
import { useFormSubmission } from '../../hooks/useFormSubmission';
import {
    clearEmailCodeHandoff,
    EMAIL_CODE_PATTERN,
    emailCodeRejectedMessage,
    emailCodeSendErrorMessage,
    type EmailCodeSource,
    peekEmailCodeHandoff,
    requestEmailSignInCode,
    verifyEmailSignInCode,
} from '../../lib/auth/email-code-sign-in';
import {
  hasNativeGoogleConfigError,
  shouldUseNativeGoogleSignIn,
  signInWithNativeGoogle,
} from '../../lib/auth/google-native';
import { assessSessionMfa } from '../../lib/auth/mfa-gate';
import { signOutOnThisDevice } from '../../lib/auth/sign-out';
import {
    APPLE_CANCELED_CODE,
    describeAuthError,
    isUserInitiatedGooglePromptResult,
    socialAuthRetryMessage,
} from '../../lib/auth/social-auth-failure';
import { capture as posthogCapture, identify as posthogIdentify } from '../../lib/posthog';
import { ROUTES } from '../../lib/routes';
import { safeManageRedirect } from '../../lib/navigation/manage-route';
import { analyticsService } from '../../lib/services/analytics-service';
import { storage } from '../../lib/storage';
import { hasLocalOnboardingFlag } from '../../lib/storage/onboarding';
import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { emitAuthLoginSuccess, runAuthStageWithTimeout } from '../../lib/utils/auth-diagnostics';
import {
    AUTH_RETRY_CONFIG,
    generateCorrelationId,
    getAuthErrorMessage,
    isTimeoutError,
    parseAuthError,
} from '../../lib/utils/auth-errors';
import { suggestEmailCorrection, validateEmail } from '../../lib/utils/auth-validation';
import { CAPTCHA_THRESHOLD } from '../../lib/utils/captcha';
import { getUserFriendlyError } from '../../lib/utils/error-messages';
import { markInitialNavigationDone } from '../initial-navigation/initialNavigation';

WebBrowser.maybeCompleteAuthSession();

// Storage keys that persist the failed-attempt throttle across remounts of the
// sign-in screen, so the CAPTCHA and lockout survive a navigation or reload.
const LOGIN_ATTEMPTS_KEY = 'loginAttempts';
const LOGIN_ATTEMPTS_AT_KEY = 'loginAttemptsAt';
const LOCKOUT_UNTIL_KEY = 'lockoutUntil';

/**
 * How long a persisted failed-attempt count stays meaningful.
 *
 * The throttle exists to slow down an active guessing burst, not to gate a
 * legitimate user forever. Without this the counter only ever reset on a
 * SUCCESSFUL sign-in, so three fumbled passwords at any point in the app's
 * lifetime left the CAPTCHA permanently armed across restarts — and because
 * an unsolved CAPTCHA makes the Sign In button reject the attempt locally
 * before any request is sent, that presented as "sign-in stopped working".
 */
const LOGIN_THROTTLE_TTL_MS = 15 * 60 * 1000;

/** Failed attempts before the CAPTCHA appears is CAPTCHA_THRESHOLD; this is the lockout point. */
const LOCKOUT_AFTER_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 5 * 60 * 1000;

export default function SignInRoute() {
  return <SignInForm />;
}

export function SignInForm() {
  const AUTH_STAGE_TIMEOUTS_MS = {
    signIn: AUTH_RETRY_CONFIG.AUTH_TIMEOUT,
    socialSignIn: AUTH_RETRY_CONFIG.SOCIAL_AUTH_TIMEOUT,
    mfaCheck: 10000,
    profileCheck: AUTH_RETRY_CONFIG.PROFILE_TIMEOUT,
    localOnboardingCheck: 2000,
  } as const;

  const runStageWithTimeout = async <T,>(
    stage: keyof typeof AUTH_STAGE_TIMEOUTS_MS,
    promiseFactory: () => PromiseLike<T>,
    correlationId: string
  ): Promise<T> => {
    return runAuthStageWithTimeout({
      correlationId,
      stage: `sign-in:${stage}`,
      timeoutMs: AUTH_STAGE_TIMEOUTS_MS[stage],
      run: promiseFactory,
      metadata: {
        surface: 'sign-in-form',
      },
    });
  };

  const { theme, isDark } = useAppThemeContext();
  const router = useRouter();
  const { redirect_to: redirectToParam } = useLocalSearchParams<{ redirect_to?: string | string[] }>();
  const postLoginTarget = safeManageRedirect(redirectToParam);
  const navigateToApp = () => {
    if (postLoginTarget) {
      router.replace(postLoginTarget as Href);
    } else {
      router.replace({ pathname: ROUTES.TABS.BOUNTY_APP, params: { tab: 'bounty' } });
    }
  };
  const navigateToMfa = () => {
    router.replace(
      (postLoginTarget
        ? { pathname: ROUTES.AUTH.MFA_CHALLENGE, params: { redirect_to: postLoginTarget } }
        : ROUTES.AUTH.MFA_CHALLENGE) as Href
    );
  };
  // Sign-up hands over here after it already sent a code to an address that
  // has an account (409 email_already_registered) — open straight on the
  // code field instead of asking for a password the person may never have had.
  const [codeHandoff] = useState(() => peekEmailCodeHandoff());
  const emailCodeSourceRef = useRef<EmailCodeSource>(codeHandoff?.source ?? 'sign_in_form');
  const [verifyPressed, setVerifyPressed] = useState(false);
  const [identifier, setIdentifier] = useState(codeHandoff?.email ?? ''); // email or username
  const [password, setPassword] = useState('');
  const [emailCodeMode, setEmailCodeMode] = useState(Boolean(codeHandoff));
  const [emailCodeSent, setEmailCodeSent] = useState(Boolean(codeHandoff));
  const [emailCode, setEmailCode] = useState('');
  const [emailCodeLoading, setEmailCodeLoading] = useState(false);
  // Shown beside the code field: the shared banner sits above the email
  // input, out of view while the code is being entered.
  const [emailCodeError, setEmailCodeError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ [key: string]: string }>({});
  const [emailSuggestion, setEmailSuggestion] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [loginAttempts, setLoginAttempts] = useState(0);
  const [lockoutUntil, setLockoutUntil] = useState<number | null>(null);
  // Guards the persistence effects so they do not overwrite stored values
  // before the mount effect has loaded them.
  const [throttleHydrated, setThrottleHydrated] = useState(false);
  const [captchaVerified, setCaptchaVerified] = useState(false);
  const captchaShownRef = useRef(false);
  // Timestamp of the failure that produced the CURRENT value of `loginAttempts`.
  //
  // This is the authoritative age of the throttle and must survive a remount
  // unchanged. Persisting `Date.now()` from the write-back effect instead
  // re-stamped the counter every single time the screen mounted and rehydrated
  // a stored count, so LOGIN_THROTTLE_TTL_MS could never elapse: a user who
  // once mistyped their password three times kept a permanently-armed CAPTCHA,
  // and every Sign In tap after that was rejected locally before any request
  // went out. Only a genuine new failure may move this forward.
  const attemptsAtRef = useRef<number | null>(null);
  console.log('[sign-in] Component rendered', { loginAttempts, lockoutUntil, captchaVerified });
  const passwordRef = useRef<TextInput>(null);
  const scrollViewRef = useRef<ScrollView>(null);
  const captchaRef = useRef<View>(null);
  // Re-render source for the live lockout countdown; only ticks while locked out.
  const [nowTick, setNowTick] = useState(() => Date.now());

  // Derive active lockout and CAPTCHA requirement each render so expired
  // lockout timestamps are handled correctly without an extra state update.
  const isLockoutActive = lockoutUntil !== null && Date.now() < lockoutUntil;
  const captchaRequired = loginAttempts >= CAPTCHA_THRESHOLD && !isLockoutActive;
  // Seconds left in the current lockout, driven by `nowTick` so the Sign In
  // label counts down live instead of showing one stale, broken-looking value.
  const lockoutSecondsRemaining =
    lockoutUntil !== null ? Math.max(0, Math.ceil((lockoutUntil - nowTick) / 1000)) : 0;
  const [socialAuthLoading, setSocialAuthLoading] = useState(false);
  const [socialAuthError, setSocialAuthError] = useState<string | null>(null);
  const socialLoginStartMsRef = useRef<number | null>(null);
  // Correlation id for the Google attempt currently in flight — set once in
  // the button's onPress and reused by the `response` effect below (which
  // fires on a later render, once the prompt resolves) for every event it
  // emits. Without this the onPress's AUTH_ATTEMPT_STARTED and the effect's
  // eventual AUTH_ATTEMPT_FAILED each minted their own id via
  // generateCorrelationId, so the two could never be stitched together in
  // analytics. See hooks/useSocialAuth.ts for the same fix on the onboarding
  // copy of this flow.
  const googleCorrelationIdRef = useRef<string | null>(null);

  // Use form submission hook with rate limiting
  const {
    submit: handleSubmit,
    isSubmitting,
    error: authError,
    reset: resetError,
  } = useFormSubmission(
    async () => {
      const loginStartMs = Date.now();
      // Generate correlation ID for tracking this auth attempt
      const correlationId = generateCorrelationId('signin');
      console.log('[sign-in] Starting sign-in process', { correlationId });

      // Check Supabase configuration first
      if (!isSupabaseConfigured) {
        console.error('[sign-in] Supabase is not configured!', { correlationId });
        throw new Error('Authentication service is not configured. Please contact support.');
      }

      // Log Supabase configuration status for debugging (development only to avoid leaking env details)
      if (typeof __DEV__ !== 'undefined' && __DEV__) {
        console.log('[sign-in] Supabase configured:', {
          correlationId,
          hasUrl: Boolean(process.env.EXPO_PUBLIC_SUPABASE_URL),
          hasKey: Boolean(
            process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY
          ),
          urlPrefix: process.env.EXPO_PUBLIC_SUPABASE_URL?.substring(0, 15) + '...',
        });
      }

      // Check for lockout first — lockout takes precedence over CAPTCHA.
      // The CAPTCHA UI is hidden while locked out (captchaRequired is false), so
      // the CAPTCHA error below is intentionally unreachable in the lockout state.
      if (isLockoutActive) {
        const remainingSeconds = Math.ceil((lockoutUntil! - Date.now()) / 1000);
        analyticsService.trackEvent('auth_signin_blocked', {
          reason: 'lockout',
          remaining_seconds: remainingSeconds,
        });
        throw new Error(`Too many failed attempts. Please wait ${remainingSeconds} seconds.`);
      }

      // Require CAPTCHA to be solved after the threshold.
      //
      // This rejects the tap locally — no request is made — so it MUST be
      // unmistakable in the UI, otherwise it reads as a broken button. The
      // field error anchors the message to the challenge itself in addition to
      // the banner, and the event makes the block visible in analytics.
      if (captchaRequired && !captchaVerified) {
        analyticsService.trackEvent('auth_signin_blocked', {
          reason: 'captcha_required',
          attempts: loginAttempts,
        });
        setFieldErrors(prev => ({
          ...prev,
          captcha: 'Answer the security question below, then tap Sign In again.',
        }));
        throw new Error('Please complete the security check below before signing in.');
      }

      if (!validateForm()) {
        throw new Error('Please fix the form errors');
      }

      // Genuine funnel event — fires once local pre-checks (lockout, CAPTCHA,
      // form validation) pass and we're actually about to hit Supabase. Keep
      // this the only "attempt started" signal for this flow; the internal
      // per-stage traces below (signIn/mfaCheck/profileCheck) stay local-only.
      posthogCapture('AUTH_ATTEMPT_STARTED', { correlation_id: correlationId, method: 'email' });

      try {
        // If identifier may be username, your backend should resolve username -> email.
        // Here we assume email sign-in
        if (typeof __DEV__ !== 'undefined' && __DEV__) {
          console.log(
            '[sign-in] Attempting to sign in with email:',
            identifier.trim().toLowerCase(),
            { correlationId }
          );
        } else {
          console.log('[sign-in] Attempting to sign in (email redacted for production)', {
            correlationId,
          });
        }

        // SIMPLIFIED AUTH FLOW: Let Supabase handle its own timeouts and network logic
        // The previous complex retry/timeout logic was causing valid requests to fail
        // See SIGN_IN_SIMPLIFICATION_SUMMARY.md for detailed rationale
        console.log(`[sign-in] Calling supabase.auth.signInWithPassword...`, { correlationId });

        const { data, error } = await runStageWithTimeout(
          'signIn',
          () =>
            supabase.auth.signInWithPassword({
              email: identifier.trim().toLowerCase(),
              password,
            }),
          correlationId
        );

        console.log(`[sign-in] Auth response received:`, {
          correlationId,
          hasData: Boolean(data),
          hasError: Boolean(error),
          errorMessage: error?.message,
        });

        if (error) {
          console.error('[sign-in] Authentication error:', error, { correlationId });

          // Parse error using centralized handler
          const authError = parseAuthError(error, correlationId);

          // Track failed login attempts
          const newAttempts = loginAttempts + 1;

          // Lock out after LOCKOUT_AFTER_ATTEMPTS consecutive failures.
          //
          // The counter is reset at the same time: the lockout IS the penalty
          // for this burst, and leaving the count at/above the threshold meant
          // every later failure re-armed another full lockout, so a user who
          // kept trying could never get back in. Serving the lockout now
          // returns them to a clean slate.
          if (newAttempts >= LOCKOUT_AFTER_ATTEMPTS) {
            const lockout = Date.now() + LOCKOUT_DURATION_MS;
            setLoginAttempts(0);
            setLockoutUntil(lockout);
            setCaptchaVerified(false);
            throw new Error(
              `Too many failed attempts. Please try again in ${LOCKOUT_DURATION_MS / 60000} minutes.`
            );
          }

          // A real failed request is the only thing allowed to move the
          // throttle's clock forward, so the TTL measures an active burst of
          // bad attempts rather than "how recently the screen was opened".
          attemptsAtRef.current = Date.now();
          setLoginAttempts(newAttempts);

          // Use centralized error message, and carry the failure category on
          // the thrown error so the outer catch reports a real reason on
          // AUTH_ATTEMPT_FAILED instead of the always-empty err.code.
          const signInError = new Error(authError.userMessage);
          (signInError as any).code = authError.category;
          throw signInError;
        }

        // Reset login attempts on success
        setLoginAttempts(0);
        setLockoutUntil(null);
        setCaptchaVerified(false);

        console.log('[sign-in] Authentication successful', { correlationId });

        // Save the email for prefill convenience next time — unconditional
        // now that session persistence itself is always-on and no longer
        // tied to a "remember me" choice.
        try {
          await storage.setItem('lastUsedEmail', identifier.trim().toLowerCase());
        } catch (error) {
          console.error('[sign-in] Failed to save last-used email:', error, {
            correlationId,
          });
        }

        if (data.session) {
          // Identify the user in PostHog (safe no-op if the client isn't
          // configured). No sign-in event here: `user_logged_in` (auth
          // provider, every method) is the business event and
          // AUTH_LOGIN_SUCCESS the diagnostic one; an email-only "Sign In"
          // was a third copy, retired 2026-10-06.
          try {
            posthogIdentify(data.session.user.id, {
              email: data.session.user.email,
              name:
                (data.session.user.user_metadata as any)?.full_name ||
                (data.session.user.user_metadata as any)?.name,
            });
          } catch {
            // swallow analytics errors
          }

          // MFA CHECK: If the user has 2FA enrolled, they must complete a TOTP challenge
          // before accessing the app (elevating from AAL1 to AAL2).
          try {
            const { data: aal } = await runStageWithTimeout(
              'mfaCheck',
              () => supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
              correlationId
            );
            if (aal?.nextLevel === 'aal2' && aal?.currentLevel !== 'aal2') {
              console.log('[sign-in] MFA challenge required, redirecting to MFA screen', {
                correlationId,
              });
              navigateToMfa();
              try {
                markInitialNavigationDone();
              } catch {}
              return;
            }
          } catch (mfaCheckError: any) {
            // Fail-closed: if we cannot determine MFA level, block sign-in to avoid bypassing 2FA
            console.error('[sign-in] Could not determine MFA level, blocking sign-in', {
              correlationId,
            });
            // Preserve the timeout signal on the rethrown error — otherwise a
            // timed-out MFA check reaches the outer catch as a plain Error and
            // AUTH_ATTEMPT_FAILED reports outcome: 'rejected' instead of
            // 'timed_out'.
            const mfaBlockedError: Error & { code?: string; failureStage?: string } = new Error(
              'Unable to verify multi-factor authentication status. Please try again.'
            );
            mfaBlockedError.failureStage = 'mfa_check';
            if (isTimeoutError(mfaCheckError) || mfaCheckError?.code === 'AUTH_STAGE_TIMEOUT') {
              mfaBlockedError.code = 'AUTH_STAGE_TIMEOUT';
            } else {
              // Without an explicit code this reached AUTH_ATTEMPT_FAILED as
              // `error_code: 'unknown'`, identical to every other uncategorised
              // failure — so a sign-in blocked by the fail-closed MFA gate was
              // indistinguishable in analytics from a wrong password.
              mfaBlockedError.code = 'mfa_check_failed';
            }
            // Fail closed all the way: don't leave the unverified session on
            // this device.
            await signOutOnThisDevice();
            throw mfaBlockedError;
          }

          // OPTIMIZED: Quick profile check with fast timeout and immediate navigation
          // The AuthProvider will handle full profile sync in the background
          console.log('[sign-in] Performing quick profile check for:', data.session.user.id, {
            correlationId,
          });

          try {
            // Profile check to determine onboarding status
            // Let Supabase SDK handle network timeouts and retry logic
            const { data: profile, error: profileError } = await runStageWithTimeout(
              'profileCheck',
              () =>
                supabase
                  .from('profiles')
                  .select('username, onboarding_completed')
                  .eq('id', data.session.user.id)
                  .single(),
              correlationId
            );

            if (profileError) {
              // If profile doesn't exist (PGRST116), user needs onboarding
              if (profileError.code === 'PGRST116') {
                console.log('[sign-in] No profile found, redirecting to onboarding', {
                  correlationId,
                });
                router.replace('/onboarding');
                try {
                  markInitialNavigationDone();
                } catch {}
                return;
              }
              // For other errors, proceed to app - AuthProvider will handle sync
              console.log(
                '[sign-in] Profile check error, proceeding to app:',
                profileError.message,
                { correlationId }
              );
              await emitAuthLoginSuccess({
                correlationId,
                userId: data.session.user.id,
                totalDurationMs: Date.now() - loginStartMs,
                method: 'email',
                destination: ROUTES.TABS.BOUNTY_APP,
                metadata: { reason: 'profile_error_fallback' },
              });
              navigateToApp();
              return;
            }

            // Check if user needs to complete onboarding
            // User needs onboarding if:
            // 1. No profile exists
            // 2. Profile exists but has no username (incomplete)
            // 3. Profile exists but onboarding_completed is not true (handles false, null, undefined)
            if (!profile || !profile.username || profile.onboarding_completed !== true) {
              // Before redirecting, check the per-user AsyncStorage flag as a fallback.
              // The Supabase write may have failed on a prior session; the local flag
              // is the only reliable signal that onboarding was actually completed.
              // Only trust the flag when a username exists (i.e. the username step ran).
              if (
                profile?.username &&
                (await runStageWithTimeout(
                  'localOnboardingCheck',
                  () => hasLocalOnboardingFlag(data.session.user.id),
                  correlationId
                ))
              ) {
                console.log(
                  '[sign-in] Supabase flag missing but local flag set — skipping onboarding',
                  { correlationId }
                );
                await emitAuthLoginSuccess({
                  correlationId,
                  userId: data.session.user.id,
                  totalDurationMs: Date.now() - loginStartMs,
                  method: 'email',
                  destination: ROUTES.TABS.BOUNTY_APP,
                  metadata: { reason: 'local_onboarding_flag' },
                });
                navigateToApp();
                try {
                  markInitialNavigationDone();
                } catch {}
              } else {
                // User needs to complete onboarding
                console.log(
                  '[sign-in] Profile incomplete or onboarding not completed, redirecting to onboarding',
                  {
                    correlationId,
                    hasUsername: !!profile?.username,
                    onboardingCompleted: profile?.onboarding_completed,
                  }
                );
                await emitAuthLoginSuccess({
                  correlationId,
                  userId: data.session.user.id,
                  totalDurationMs: Date.now() - loginStartMs,
                  method: 'email',
                  destination: '/onboarding',
                  metadata: { reason: 'profile_incomplete' },
                });
                router.replace('/onboarding');
                try {
                  markInitialNavigationDone();
                } catch {}
              }
            } else {
              // User has completed onboarding, go to app
              console.log('[sign-in] Profile complete, redirecting to app', { correlationId });
              await emitAuthLoginSuccess({
                correlationId,
                userId: data.session.user.id,
                totalDurationMs: Date.now() - loginStartMs,
                method: 'email',
                destination: ROUTES.TABS.BOUNTY_APP,
                metadata: { reason: 'profile_complete' },
              });
              navigateToApp();
              try {
                markInitialNavigationDone();
              } catch {}
            }
          } catch {
            // On error, proceed to app and let AuthProvider handle it
            // This prevents blocking the user from signing in due to profile check issues
            console.log(
              '[sign-in] Profile check error, proceeding to app. AuthProvider will sync.',
              { correlationId }
            );
            await emitAuthLoginSuccess({
              correlationId,
              userId: data.session.user.id,
              totalDurationMs: Date.now() - loginStartMs,
              method: 'email',
              destination: ROUTES.TABS.BOUNTY_APP,
              metadata: { reason: 'profile_check_exception_fallback' },
            });
            navigateToApp();
          }
        } else {
          // Supabase reported no error but returned no session. The only
          // documented cause is a confirmation-gated account, so name it
          // rather than reporting a generic failure the user cannot act on.
          const noSessionError: Error & { code?: string; failureStage?: string } = new Error(
            'Your account needs to be confirmed before you can sign in. Check your inbox for the confirmation link.'
          );
          noSessionError.code = 'session_missing_after_signin';
          noSessionError.failureStage = 'session_establish';
          throw noSessionError;
        }
      } catch (err: any) {
        console.error('[sign-in] Sign-in error:', err, { correlationId });

        const timedOut = isTimeoutError(err) || err?.code === 'AUTH_STAGE_TIMEOUT';
        const parsed = parseAuthError(err, correlationId);
        posthogCapture('AUTH_ATTEMPT_FAILED', {
          correlation_id: correlationId,
          method: 'email',
          error_code: err?.code ?? parsed.category,
          // Which step of the flow rejected. Previously absent, so a failure
          // after a SUCCESSFUL password exchange (MFA gate, missing session)
          // looked exactly like a rejected password in the funnel.
          failure_stage: err?.failureStage ?? 'sign_in_request',
          error_category: parsed.category,
          user_initiated: false,
          outcome: timedOut ? 'timed_out' : 'rejected',
        });

        // If this is already a user-facing Error thrown intentionally above
        // (e.g. from the auth-error handler, MFA block, or lockout check),
        // re-throw it directly.  Calling parseAuthError on an already-processed
        // message would incorrectly map it to "An unexpected error occurred."
        if (err instanceof Error) {
          if (isTimeoutError(err) || (err as any)?.code === 'AUTH_STAGE_TIMEOUT') {
            throw new Error(
              'Sign-in is taking longer than expected. Please check your connection and try again.'
            );
          }
          throw err;
        }

        // For raw non-Error objects (e.g. unexpected Supabase API responses),
        // sanitize before surfacing to the user.
        const authError = parseAuthError(err, correlationId);
        throw new Error(authError.userMessage);
      }
    },
    {
      // No time-based cooldown: duplicate submissions are already impossible
      // while one is in flight (useFormSubmission's concurrency guard), and a
      // cooldown here would silently swallow the retry tap that follows a
      // fast local rejection (validation error, CAPTCHA required, lockout) —
      // the "Sign In / Try Again stops working" beta report.
      debounceMs: 0,
    }
  );

  // Google config (safe placeholders keep the app from crashing)
  const iosGoogleClientId =
    process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID || 'placeholder-ios-client-id';
  const androidGoogleClientId =
    process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID || 'placeholder-android-client-id';
  const webGoogleClientId =
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID || 'placeholder-web-client-id';
  const googleClientIdForPlatform = Platform.select({
    ios: iosGoogleClientId,
    android: androidGoogleClientId,
    default: webGoogleClientId,
  });
  // Android uses the native account picker; see lib/auth/google-native.ts.
  const useNativeGoogle = shouldUseNativeGoogleSignIn(webGoogleClientId);
  // Google is available when the native picker is ready (it needs only the
  // web client ID), or when this platform's browser client ID is set for the
  // browser flow. Requiring the Android client ID hid Google on Android
  // even though the picker never uses it. After a Google configuration error
  // (DEVELOPER_ERROR) Google stays off for the rest of the session: a retry
  // cannot succeed, so the person goes to email.
  const isGoogleConfigured =
    !hasNativeGoogleConfigError() &&
    (useNativeGoogle ||
      Boolean(googleClientIdForPlatform && !googleClientIdForPlatform.includes('placeholder')));

  // NOTE: Do NOT pass a custom `redirectUri` here. Google's iOS OAuth client
  // only accepts the reversed-client-id scheme (com.googleusercontent.apps.*),
  // its Android client validates by package name + SHA-1 (no redirect URI),
  // and the Web client requires a pre-registered HTTPS URI. The
  // `expo-auth-session/providers/google` provider auto-derives the correct
  // redirect per platform from the platform-specific client IDs below.
  // Forcing a custom scheme like `bountyexpo-workspace://auth/callback`
  // causes Google to reject the request with "Error 400: invalid_request"
  // ("Access blocked: Authorization Error").
  //
  // IMPORTANT: always pass iosClientId/androidClientId/webClientId so the hook doesn’t throw on iOS
  const [request, response, promptAsync] = useIdTokenAuthRequest({
    responseType: ResponseType.IdToken,
    clientId: Platform.select({
      ios: iosGoogleClientId,
      android: androidGoogleClientId,
      default: webGoogleClientId,
    })!,
    iosClientId: iosGoogleClientId,
    androidClientId: androidGoogleClientId,
    webClientId: webGoogleClientId,
    scopes: ['openid', 'email', 'profile'],
  });

  // Prefill the last-used email on mount (pure convenience — unrelated to
  // session persistence, which is always-on now).
  useEffect(() => {
    // The handoff already carries the address the code went to.
    if (codeHandoff) return;
    const loadSavedEmail = async () => {
      try {
        const savedEmail = await storage.getItem('lastUsedEmail');
        if (savedEmail) {
          setIdentifier(savedEmail);
        }
      } catch (error) {
        console.error('[sign-in] Failed to load saved email:', error);
      }
    };
    loadSavedEmail();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restore the persisted failed-attempt throttle on mount so a remount does
  // not reset the count and let the CAPTCHA silently never appear.
  //
  // The count is only honoured while it is still FRESH (LOGIN_THROTTLE_TTL_MS).
  // A stale count is discarded: an attempt counter that only ever cleared on a
  // successful sign-in meant a user who once mistyped their password three
  // times carried an armed CAPTCHA forever, and every Sign In tap after that
  // was rejected locally before any request went out.
  useEffect(() => {
    const loadThrottle = async () => {
      try {
        const [savedAttempts, savedAttemptsAt, savedLockout] = await Promise.all([
          storage.getItem(LOGIN_ATTEMPTS_KEY),
          storage.getItem(LOGIN_ATTEMPTS_AT_KEY),
          storage.getItem(LOCKOUT_UNTIL_KEY),
        ]);

        const lockout = savedLockout ? parseInt(savedLockout, 10) : NaN;
        const lockoutStillActive = Number.isFinite(lockout) && Date.now() < lockout;
        if (lockoutStillActive) {
          setLockoutUntil((currentLockout) =>
            currentLockout === null ? lockout : Math.max(currentLockout, lockout)
          );
        } else if (Number.isFinite(lockout)) {
          // Lockout already served — drop it, along with the attempt count that
          // caused it. The lockout WAS the penalty for that burst; carrying the
          // count forward would drop the user straight from a served lockout
          // into a permanently-required CAPTCHA.
          void storage.removeItem(LOCKOUT_UNTIL_KEY);
          void storage.removeItem(LOGIN_ATTEMPTS_KEY);
          void storage.removeItem(LOGIN_ATTEMPTS_AT_KEY);
          setThrottleHydrated(true);
          return;
        }

        const attempts = savedAttempts ? parseInt(savedAttempts, 10) : NaN;
        const attemptsAt = savedAttemptsAt ? parseInt(savedAttemptsAt, 10) : NaN;
        const attemptsAreFresh =
          Number.isFinite(attemptsAt) && Date.now() - attemptsAt < LOGIN_THROTTLE_TTL_MS;

        if (Number.isFinite(attempts) && attempts > 0 && attemptsAreFresh) {
          // Carry the STORED timestamp forward, so the TTL keeps ageing from
          // the original failure rather than restarting at this mount.
          attemptsAtRef.current = Math.max(attemptsAtRef.current ?? 0, attemptsAt);
          setLoginAttempts((currentAttempts) => Math.max(currentAttempts, attempts));
        } else if (Number.isFinite(attempts)) {
          void storage.removeItem(LOGIN_ATTEMPTS_KEY);
          void storage.removeItem(LOGIN_ATTEMPTS_AT_KEY);
        }
      } catch (error) {
        console.error('[sign-in] Failed to load login throttle:', error);
      } finally {
        setThrottleHydrated(true);
      }
    };
    loadThrottle();
  }, []);

  // Persist the throttle whenever it changes, once hydrated. The timestamp is
  // written alongside the count so the TTL above can age it out.
  useEffect(() => {
    if (!throttleHydrated) return;
    if (loginAttempts > 0) {
      // Write `attemptsAtRef`, never a fresh `Date.now()` — see the ref's
      // declaration for why re-stamping here made the TTL unreachable.
      if (attemptsAtRef.current === null) attemptsAtRef.current = Date.now();
      void storage.setItem(LOGIN_ATTEMPTS_KEY, String(loginAttempts));
      void storage.setItem(LOGIN_ATTEMPTS_AT_KEY, String(attemptsAtRef.current));
    } else {
      attemptsAtRef.current = null;
      void storage.removeItem(LOGIN_ATTEMPTS_KEY);
      void storage.removeItem(LOGIN_ATTEMPTS_AT_KEY);
    }
  }, [loginAttempts, throttleHydrated]);

  // Age the throttle out while the screen is OPEN, not only across mounts.
  //
  // Without this a user sitting on the sign-in screen with an armed CAPTCHA
  // they cannot clear has no way forward: the TTL is only ever consulted by
  // the mount-time hydration effect, so the challenge stays required for as
  // long as the screen stays mounted. Mirrors the lockout expiry timer below.
  useEffect(() => {
    if (!throttleHydrated || loginAttempts <= 0) return;
    const attemptsAt = attemptsAtRef.current;
    if (attemptsAt === null) return;
    const remaining = attemptsAt + LOGIN_THROTTLE_TTL_MS - Date.now();
    if (remaining <= 0) {
      setLoginAttempts(0);
      setCaptchaVerified(false);
      return;
    }
    const timer = setTimeout(() => {
      setLoginAttempts(0);
      setCaptchaVerified(false);
    }, remaining);
    return () => clearTimeout(timer);
  }, [loginAttempts, throttleHydrated]);

  // A lockout that has elapsed must not leave the counter sitting at the
  // CAPTCHA threshold: the user has served the penalty and should get a clean
  // form back. Without this the screen came out of a lockout straight into a
  // permanently-required CAPTCHA.
  useEffect(() => {
    if (lockoutUntil === null) return;
    const remaining = lockoutUntil - Date.now();
    if (remaining <= 0) {
      setLockoutUntil(null);
      setLoginAttempts(0);
      setCaptchaVerified(false);
      return;
    }
    const timer = setTimeout(() => {
      setLockoutUntil(null);
      setLoginAttempts(0);
      setCaptchaVerified(false);
    }, remaining);
    return () => clearTimeout(timer);
  }, [lockoutUntil]);

  useEffect(() => {
    if (!throttleHydrated) return;
    if (lockoutUntil !== null) {
      void storage.setItem(LOCKOUT_UNTIL_KEY, String(lockoutUntil));
    } else {
      void storage.removeItem(LOCKOUT_UNTIL_KEY);
    }
  }, [lockoutUntil, throttleHydrated]);

  // Capture the CAPTCHA lifecycle so this flow is measurable instead of
  // inferred. Fire "shown" once each time the check appears.
  useEffect(() => {
    if (captchaRequired && !captchaShownRef.current) {
      captchaShownRef.current = true;
      posthogCapture('AUTH_CAPTCHA_SHOWN', { attempts: loginAttempts });
    } else if (!captchaRequired) {
      captchaShownRef.current = false;
    }
  }, [captchaRequired, loginAttempts]);

  // Tick once a second while locked out so the Sign In label shows a live
  // countdown. Runs only during the lockout, so it costs nothing otherwise.
  useEffect(() => {
    if (!isLockoutActive) return;
    setNowTick(Date.now());
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isLockoutActive]);

  // Bring the CAPTCHA into view. When the challenge arms it renders below the
  // fold, so a user who never scrolls sees only a Sign In button that rejects
  // every tap — the "greyed out and untappable" report. Optional chaining keeps
  // this safe under test renderers that stub the native measure methods.
  // Measure against the ScrollView's inner content view, not its viewport:
  // scrollTo takes an absolute content offset, and a viewport-relative y shifts
  // by the current scroll position, so a tap after scrolling would jump back up.
  const scrollToCaptcha = useCallback(() => {
    const scroll = scrollViewRef.current;
    const target = captchaRef.current;
    const contentNode = scroll?.getInnerViewNode?.();
    if (!scroll || !target?.measureLayout || !contentNode) return;
    target.measureLayout(
      contentNode,
      (_x: number, y: number) => scroll.scrollTo({ y: Math.max(0, y - 16), animated: true }),
      () => {}
    );
  }, []);

  useEffect(() => {
    if (!captchaRequired) return;
    // Defer one tick so the challenge has laid out before we measure it.
    const id = setTimeout(scrollToCaptcha, 50);
    return () => clearTimeout(id);
  }, [captchaRequired, scrollToCaptcha]);

  // Wrap submission so a tap blocked by the CAPTCHA also scrolls the challenge
  // into view, instead of only dropping a message into the banner above.
  const onSignInPress = useCallback(() => {
    if (!isLockoutActive && captchaRequired && !captchaVerified) {
      scrollToCaptcha();
    }
    handleSubmit();
  }, [isLockoutActive, captchaRequired, captchaVerified, scrollToCaptcha, handleSubmit]);

  const signInLabel = isLockoutActive
    ? `Try again in ${lockoutSecondsRemaining}s`
    : captchaRequired && !captchaVerified
      ? 'Complete the security check'
      : 'Sign In';

  const getFieldError = (field: string) => fieldErrors[field];

  const validateForm = () => {
    const errors: Record<string, string> = {};

    const emailError = validateEmail(identifier);
    if (emailError) {
      errors.identifier = emailError;
    }

    if (!password) {
      errors.password = 'Password is required';
    } else if (password.length < 6) {
      errors.password = 'Password must be at least 6 characters';
    }

    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const sendEmailCode = async () => {
    const email = identifier.trim().toLowerCase();
    const emailError = validateEmail(email);
    if (emailError) {
      setFieldErrors((prev) => ({ ...prev, identifier: emailError }));
      return;
    }
    setEmailCodeLoading(true);
    setSocialAuthError(null);
    setEmailCodeError(null);
    try {
      await requestEmailSignInCode(email, emailCodeSourceRef.current, { isResend: emailCodeSent });
      setEmailCodeSent(true);
    } catch (error) {
      const message = emailCodeSendErrorMessage(error) ?? getUserFriendlyError(error).message;
      if (emailCodeSent) setEmailCodeError(message);
      else setSocialAuthError(message);
    } finally {
      setEmailCodeLoading(false);
    }
  };

  const verifyEmailCode = async () => {
    if (emailCodeLoading) return;
    Keyboard.dismiss();
    const email = identifier.trim().toLowerCase();
    // Supabase's email OTP length is a project setting (6–10 digits), so
    // don't hard-code 6 here or longer codes are truncated and rejected.
    if (!EMAIL_CODE_PATTERN.test(emailCode.trim())) {
      setEmailCodeError('Enter the full code from your email.');
      return;
    }
    setEmailCodeLoading(true);
    setSocialAuthError(null);
    setEmailCodeError(null);
    try {
      await verifyEmailSignInCode(email, emailCode.trim(), emailCodeSourceRef.current);
      clearEmailCodeHandoff();
      try {
        await storage.setItem('lastUsedEmail', email);
      } catch {
        /* prefill is a convenience */
      }

      const { data: aal, error: aalError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      if (aalError) {
        // Can't tell whether a second factor is due: don't keep the session.
        await signOutOnThisDevice();
        throw aalError;
      }
      if (aal?.nextLevel === 'aal2' && aal.currentLevel !== 'aal2') {
        navigateToMfa();
        return;
      }
      router.replace(
        (postLoginTarget
          ? { pathname: '/', params: { redirect_to: postLoginTarget } }
          : '/') as Href
      );
    } catch (error) {
      setEmailCodeError(emailCodeRejectedMessage(error) ?? getUserFriendlyError(error).message);
    } finally {
      setEmailCodeLoading(false);
    }
  };

  // Handle Google auth completion -> exchange id_token with Supabase
  useEffect(() => {
    const run = async () => {
      if (!isGoogleConfigured) {
        setSocialAuthLoading(false);
        return;
      }
      if (!response) {
        setSocialAuthLoading(false);
        return;
      }
      if (response.type !== 'success') {
        // User cancelled or error — clear the loading spinner set in onPress
        setSocialAuthLoading(false);
        // Every non-success outcome is reported. `dismiss` and `locked` used to
        // fall through here with no message and no event, which is exactly how
        // a misconfigured native Google client presents on Android: the
        // spinner clears and nothing at all happens. See hooks/useSocialAuth.ts
        // for the same fix on the onboarding copy of this flow.
        //
        // Reuse the id set in onPress so this failure stitches to its
        // AUTH_ATTEMPT_STARTED. The fallback only fires if this effect somehow
        // ran with no prior prompt (shouldn't happen — a response only exists
        // after the button's onPress ran).
        const socialCorrelationId =
          googleCorrelationIdRef.current ?? generateCorrelationId('signin_google');
        // True only for a cancel the person chose: see
        // isUserInitiatedGooglePromptResult for why `dismiss` never counts.
        const userInitiated = isUserInitiatedGooglePromptResult(response.type);
        if (response.type === 'error') {
          setSocialAuthError(
            response.error?.message ??
              'Google sign-in failed. Please try again or use your email and password.'
          );
        } else if (response.type === 'locked') {
          setSocialAuthError('A sign-in window is already open. Close it and try again.');
        } else if (!userInitiated) {
          setSocialAuthError(socialAuthRetryMessage('google', 'prompt'));
        }
        posthogCapture('AUTH_ATTEMPT_FAILED', {
          correlation_id: socialCorrelationId,
          method: 'google',
          error_code:
            response.type === 'error'
              ? (response.error?.code ?? 'google_prompt_error')
              : `google_prompt_${response.type}`,
          failure_stage: 'google_prompt',
          prompt_kind: 'browser',
          user_initiated: userInitiated,
          // 'locked' is an explicit rejection (a sign-in window is already
          // open — the user-facing copy above says so), not an ambient
          // dismissal, so it must not fall into the 'dismissed' bucket below.
          // Matches the outcome mapping in hooks/useSocialAuth.ts.
          outcome:
            response.type === 'error'
              ? 'unavailable'
              : response.type === 'cancel'
                ? 'cancelled'
                : response.type === 'locked'
                  ? 'rejected'
                  : 'dismissed',
        });
        return;
      }
      const idToken = response.params.id_token;
      if (!idToken) {
        setSocialAuthError('Google did not return id_token');
        setSocialAuthLoading(false);
        return;
      }
      await completeGoogleSignIn(idToken, 'browser');
    };
    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [response]);

  // Exchange a Google id token for a session and route on from there. Shared
  // by the browser flow (iOS / web, via the `response` effect above) and the
  // native Android picker (the Google button's onPress), so both report the
  // same events.
  async function completeGoogleSignIn(idToken: string, promptKind: 'browser' | 'native') {
    if (!isSupabaseConfigured) {
      setSocialAuthError(
        'Supabase is not configured. Set EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY.'
      );
      setSocialAuthLoading(false);
      return;
    }
    let socialCorrelationId: string | undefined;
    try {
      setSocialAuthLoading(true);
      console.log('[google] Starting Google sign-in with id_token');

      // Simplified: Let Supabase handle its own timeout
      // See SIGN_IN_SIMPLIFICATION_SUMMARY.md for rationale
      // Same reuse-over-regenerate rule as the failure branch above — this
      // is the same user attempt continuing into the token-exchange stage.
      socialCorrelationId =
        googleCorrelationIdRef.current ?? generateCorrelationId('signin_google');
      posthogCapture('AUTH_ATTEMPT_STARTED', {
        correlation_id: socialCorrelationId,
        method: 'google',
        stage: 'google_token_exchange',
        prompt_kind: promptKind,
      });
      const socialLoginStartMs = socialLoginStartMsRef.current ?? Date.now();
      const { data, error } = await runStageWithTimeout(
        'socialSignIn',
        () =>
          supabase.auth.signInWithIdToken({
            provider: 'google',
            token: idToken,
          }),
        socialCorrelationId
      );

      if (error) throw error;
      if (data.session) {
        // Two-factor accounts complete the challenge before anything else.
        if (assessSessionMfa(data.session) !== 'satisfied') {
          navigateToMfa();
          try {
            markInitialNavigationDone();
          } catch {}
          return;
        }
        console.log('[google] Sign-in successful, checking profile');

        // Profile check to determine onboarding status
        // Let Supabase SDK handle network timeouts and retry logic
        try {
          const { data: profile } = await runStageWithTimeout(
            'profileCheck',
            () =>
              supabase
                .from('profiles')
                .select('username, onboarding_completed')
                .eq('id', data.session.user.id)
                .single(),
            socialCorrelationId
          );

          // Check if user needs to complete onboarding
          // User needs onboarding if:
          // 1. No profile exists
          // 2. Profile exists but has no username (incomplete)
          // 3. Profile exists but onboarding_completed is not true (handles false, null, undefined)
          if (!profile || !profile.username || profile.onboarding_completed !== true) {
            // Before redirecting, check the per-user AsyncStorage flag as a fallback.
            if (
              profile?.username &&
              (await runStageWithTimeout(
                'localOnboardingCheck',
                () => hasLocalOnboardingFlag(data.session.user.id),
                socialCorrelationId
              ))
            ) {
              console.log(
                '[google] Supabase flag missing but local flag set — skipping onboarding'
              );
              await emitAuthLoginSuccess({
                correlationId: socialCorrelationId,
                userId: data.session.user.id,
                totalDurationMs: Date.now() - socialLoginStartMs,
                method: 'google',
                destination: ROUTES.TABS.BOUNTY_APP,
                metadata: { reason: 'local_onboarding_flag' },
              });
              navigateToApp();
              try {
                markInitialNavigationDone();
              } catch {}
            } else {
              // User needs to complete onboarding
              console.log(
                '[google] Profile incomplete or onboarding not completed, redirecting to onboarding',
                {
                  hasUsername: !!profile?.username,
                  onboardingCompleted: profile?.onboarding_completed,
                }
              );
              await emitAuthLoginSuccess({
                correlationId: socialCorrelationId,
                userId: data.session.user.id,
                totalDurationMs: Date.now() - socialLoginStartMs,
                method: 'google',
                destination: '/onboarding',
                metadata: { reason: 'profile_incomplete' },
              });
              router.replace('/onboarding');
              try {
                markInitialNavigationDone();
              } catch {}
            }
          } else {
            // User has completed onboarding, go to app
            await emitAuthLoginSuccess({
              correlationId: socialCorrelationId,
              userId: data.session.user.id,
              totalDurationMs: Date.now() - socialLoginStartMs,
              method: 'google',
              destination: ROUTES.TABS.BOUNTY_APP,
              metadata: { reason: 'profile_complete' },
            });
            navigateToApp();
            try {
              markInitialNavigationDone();
            } catch {}
          }
        } catch {
          console.log(
            '[google] Profile check failed, proceeding to app. AuthProvider will sync.'
          );
          // On error, proceed to app - AuthProvider will handle profile sync
          await emitAuthLoginSuccess({
            correlationId: socialCorrelationId,
            userId: data.session.user.id,
            totalDurationMs: Date.now() - socialLoginStartMs,
            method: 'google',
            destination: ROUTES.TABS.BOUNTY_APP,
            metadata: { reason: 'profile_check_exception_fallback' },
          });
          navigateToApp();
          try {
            markInitialNavigationDone();
          } catch {}
        }
      } else {
        setSocialAuthError('No session returned after Google sign-in.');
      }
    } catch (e: any) {
      const timedOut = isTimeoutError(e) || e?.code === 'AUTH_STAGE_TIMEOUT';
      setSocialAuthError(
        timedOut ? getAuthErrorMessage(e) : socialAuthRetryMessage('google', 'token_exchange', e)
      );
      console.error('[google] Error:', e);
      posthogCapture('AUTH_ATTEMPT_FAILED', {
        correlation_id: socialCorrelationId ?? 'unknown',
        method: 'google',
        error_code: e?.code ?? 'unknown',
        failure_stage: 'google_token_exchange',
        prompt_kind: promptKind,
        user_initiated: false,
        ...describeAuthError(e),
        outcome: timedOut ? 'timed_out' : 'rejected',
      });
    } finally {
      setSocialAuthLoading(false);
    }
  }

  return (
    <AnimatedScreen animationType="fade" duration={400}>
      {/* The screen owns its edges: the page colour runs under the status bar
          and the home indicator, and the form stays between them. */}
      <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: theme.background }}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={{ flex: 1 }}
      >
        <ScrollView
          ref={scrollViewRef}
          contentContainerStyle={{ flexGrow: 1 }}
          keyboardShouldPersistTaps="handled"
        >
          <View className="flex-1 px-6 pt-20 pb-8" style={{ backgroundColor: theme.background }}>
            <TouchableOpacity
              onPress={() => (router.canGoBack() ? router.back() : router.replace('/onboarding/welcome'))}
              className="self-start p-2 mb-4"
              accessibilityRole="button"
              accessibilityLabel="Go back"
            >
              <MaterialIcons name="arrow-back" size={24} color={theme.text} />
            </TouchableOpacity>
            <View className="flex-row items-center justify-center mb-10">
              <Image
                source={
                  isDark
                    ? require('../../assets/images/bounty-logo.png')
                    : require('../../assets/images/bounty-logo-green-wordmark.png')
                }
                style={{ width: 220, height: 60 }}
                resizeMode="contain"
              />
            </View>
            <View className="gap-5">
              {authError &&
                (() => {
                  const friendlyError = getUserFriendlyError(authError);
                  console.error('[sign-in] Authentication error:', authError, {
                    friendlyMessage: friendlyError,
                  });
                  return (
                    <ErrorBanner
                      error={friendlyError}
                      onDismiss={resetError}
                      onAction={friendlyError.retryable ? () => handleSubmit() : undefined}
                    />
                  );
                })()}

              {socialAuthError && (
                <ErrorBanner
                  error={getUserFriendlyError(socialAuthError)}
                  onDismiss={() => setSocialAuthError(null)}
                />
              )}

              <View>
                <Text className="text-sm mb-1" style={{ color: theme.text }}>
                  Email
                </Text>
                <TextInput
                  nativeID="identifier"
                  value={identifier}
                  onChangeText={text => {
                    setIdentifier(text);
                    setEmailCodeSent(false);
                    setEmailCode('');
                    // A different address is a fresh sign-in, not the handoff's.
                    clearEmailCodeHandoff();
                    emailCodeSourceRef.current = 'sign_in_form';
                    if (fieldErrors.identifier) {
                      setFieldErrors(prev => ({ ...prev, identifier: '' }));
                    }
                    // Editing a credential invalidates the previous failure —
                    // leaving the banner up makes a corrected attempt look
                    // like it failed again before it has even been tried.
                    if (authError) resetError();
                    setEmailSuggestion(suggestEmailCorrection(text));
                  }}
                  placeholder="you@example.com"
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoComplete="email"
                  editable={!isSubmitting}
                  className={`w-full rounded px-3 py-3 ${fieldErrors.identifier ? 'border' : ''}`}
                  style={{ backgroundColor: theme.surfaceSecondary, color: theme.text, borderColor: theme.error }}
                  textContentType={Platform.OS === 'ios' ? 'emailAddress' : undefined}
                  placeholderTextColor={theme.textDisabled}
                  returnKeyType="next"
                  blurOnSubmit={false}
                  onSubmitEditing={() => {
                    if (emailCodeMode) void sendEmailCode();
                    else passwordRef.current?.focus();
                  }}
                />
                {getFieldError('identifier') ? (
                  <ValidationMessage message={getFieldError('identifier')} />
                ) : null}
                {emailSuggestion ? (
                  <TouchableOpacity
                    onPress={() => {
                      setIdentifier(emailSuggestion);
                      setEmailSuggestion(null);
                      setFieldErrors(prev => ({ ...prev, identifier: '' }));
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`Use suggested email: ${emailSuggestion}`}
                  >
                    <Text className="text-sm mt-1" style={{ color: theme.warningText }}>
                      Did you mean <Text className="underline font-medium">{emailSuggestion}</Text>?
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              {!emailCodeMode && (
                <View>
                  <View className="flex-row items-center justify-between mb-1">
                    <Text className="text-sm" style={{ color: theme.text }}>
                      Password
                    </Text>
                    <TouchableOpacity
                      onPress={() => router.push('/auth/reset-password')}
                      accessibilityRole="link"
                      accessibilityLabel="Forgot password"
                      // With the line itself, 44 points to tap.
                      hitSlop={{ top: 13, bottom: 13, left: 13, right: 13 }}
                    >
                      <Text style={[theme.textStyles.caption, { color: theme.textSecondary }]}>Forgot password?</Text>
                    </TouchableOpacity>
                  </View>
                  <View className="relative">
                    <TextInput
                      ref={passwordRef}
                      nativeID="password"
                      value={password}
                      onChangeText={text => {
                        setPassword(text);
                        if (fieldErrors.password) {
                          setFieldErrors(prev => ({ ...prev, password: '' }));
                        }
                        if (authError) resetError();
                      }}
                      placeholder="Password"
                      secureTextEntry={!showPassword}
                      autoComplete="password"
                      editable={!isSubmitting}
                      className={`w-full rounded px-3 py-3 pr-12 ${fieldErrors.password ? 'border' : ''}`}
                      style={{ backgroundColor: theme.surfaceSecondary, color: theme.text, borderColor: theme.error }}
                      textContentType={Platform.OS === 'ios' ? 'password' : undefined}
                      placeholderTextColor={theme.textDisabled}
                      returnKeyType="done"
                      onSubmitEditing={handleSubmit}
                    />
                    <TouchableOpacity
                      onPress={() => setShowPassword(s => !s)}
                      className="absolute right-3 top-1/2 -translate-y-1/2"
                      accessibilityRole="button"
                      accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    >
                      <MaterialIcons
                        name={showPassword ? 'visibility-off' : 'visibility'}
                        size={20}
                        color={theme.text}
                      />
                    </TouchableOpacity>
                  </View>
                  {getFieldError('password') ? (
                    <ValidationMessage message={getFieldError('password')} />
                  ) : null}
                </View>
              )}

              {!emailCodeMode && captchaRequired && (
                <View ref={captchaRef} className="mt-4">
                  <Text className="text-xs mb-2" style={{ color: theme.text }}>
                    Please complete the security check below to continue signing in.
                  </Text>
                  {getFieldError('captcha') ? (
                    <ValidationMessage message={getFieldError('captcha')} />
                  ) : null}
                  <CaptchaChallenge
                    onVerified={() => {
                      setCaptchaVerified(true);
                      setFieldErrors(prev => ({ ...prev, captcha: '' }));
                      if (authError) resetError();
                      posthogCapture('AUTH_CAPTCHA_SOLVED', { attempts: loginAttempts });
                    }}
                    onReset={() => setCaptchaVerified(false)}
                  />
                </View>
              )}

              {emailCodeMode && emailCodeSent && (
                <View>
                  <Text className="text-base font-semibold mb-1" style={{ color: theme.text }}>
                    Check your email
                  </Text>
                  <Text className="text-sm mb-3" style={{ color: theme.textSecondary }}>
                    We sent a sign-in code to {identifier.trim().toLowerCase()}. Type it here. It
                    can take a minute to arrive, so check spam too.
                  </Text>
                  <TextInput
                    autoFocus
                    value={emailCode}
                    onChangeText={(value) => {
                      setEmailCode(value.replace(/\D/g, '').slice(0, 10));
                      if (emailCodeError) setEmailCodeError(null);
                    }}
                    placeholder="Code from your email"
                    keyboardType="number-pad"
                    maxLength={10}
                    editable={!emailCodeLoading}
                    autoComplete="one-time-code"
                    textContentType={Platform.OS === 'ios' ? 'oneTimeCode' : undefined}
                    returnKeyType="done"
                    onSubmitEditing={() => void verifyEmailCode()}
                    accessibilityLabel="Email sign-in code"
                    className="w-full rounded px-3 py-3"
                    style={{ backgroundColor: theme.surfaceSecondary, color: theme.text }}
                    placeholderTextColor={theme.textDisabled}
                  />
                  {emailCodeError ? <ValidationMessage message={emailCodeError} /> : null}
                  <TouchableOpacity accessibilityRole="button" onPress={() => void sendEmailCode()} disabled={emailCodeLoading} className="mt-2 self-end">
                    <Text style={{ color: theme.textSecondary }}>Send a new code</Text>
                  </TouchableOpacity>
                </View>
              )}

              {emailCodeMode && emailCodeSent ? (
                // Plain Pressable, not the animated <Button>. Verify mounts
                // with the code field, whose autoFocus raises the keyboard and
                // makes the KeyboardAvoidingView shift the layout. The shared
                // Button's native-driven transform kept hit-testing its old
                // frame after that shift, so taps missed and only dismissing the
                // keyboard (Enter) brought it back. No native-driven transform
                // here, so the hit frame follows the layout.
                <Pressable
                  key="verify-email-code"
                  onPress={() => void verifyEmailCode()}
                  disabled={emailCodeLoading}
                  accessibilityRole="button"
                  accessibilityLabel="Verify email code"
                  accessibilityState={{ disabled: emailCodeLoading, busy: emailCodeLoading || undefined }}
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  onPressIn={() => setVerifyPressed(true)}
                  onPressOut={() => setVerifyPressed(false)}
                  // Static style object, not a ({ pressed }) => style function:
                  // under the NativeWind JSX runtime the function form dropped
                  // every style on device, leaving white text on the tan page.
                  style={{
                    alignSelf: 'stretch',
                    minHeight: 52,
                    borderRadius: theme.radius.lg,
                    paddingHorizontal: theme.spacing.xl,
                    paddingVertical: theme.spacing.md,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: verifyPressed && !emailCodeLoading ? theme.primaryShade : theme.primary,
                    opacity: emailCodeLoading ? 0.6 : 1,
                    shadowColor: theme.primaryShade,
                    shadowOffset: { width: 0, height: 3 },
                    shadowOpacity: 0.3,
                    shadowRadius: 6,
                    elevation: 3,
                  }}
                >
                  {emailCodeLoading ? (
                    <ActivityIndicator size="small" color={theme.onPrimary} />
                  ) : (
                    <Text style={{ color: theme.onPrimary, fontSize: 17, lineHeight: 22, fontWeight: '700', textAlign: 'center' }}>
                      Verify code
                    </Text>
                  )}
                </Pressable>
              ) : emailCodeMode ? (
                <Button
                  key="send-email-code"
                  onPress={sendEmailCode}
                  loading={emailCodeLoading}
                  accessibilityLabel="Send email code"
                >
                  Email me a sign-in code
                </Button>
              ) : (
                <Button
                  // Same iOS stale hit frame as Verify above: the error banner
                  // mounts above and pushes this button down, so remount it.
                  key={authError || socialAuthError ? 'sign-in-after-error' : 'sign-in'}
                  onPress={onSignInPress}
                  loading={isSubmitting}
                  accessibilityLabel="Sign in"
                  accessibilityHint={
                    isLockoutActive
                      ? `Sign-in is paused. Try again in ${lockoutSecondsRemaining} seconds.`
                      : captchaRequired && !captchaVerified
                        ? 'Complete the security check below first, then sign in.'
                        : undefined
                  }
                >
                  {signInLabel}
                </Button>
              )}

              {emailCodeMode ? (
                <TouchableOpacity
                  onPress={() => {
                    setEmailCodeMode(false);
                    setEmailCodeSent(false);
                    setEmailCode('');
                    setEmailCodeError(null);
                    setSocialAuthError(null);
                    clearEmailCodeHandoff();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Use password instead"
                  className="items-center py-2"
                >
                  <Text style={{ color: theme.textSecondary }}>Use password instead</Text>
                </TouchableOpacity>
              ) : (
                // The way in for accounts with no password — most often the
                // one website checkout created. Sits above Apple and Google,
                // in plain words, and sends the code in the same tap when an
                // email is already filled in.
                <View>
                  <Button
                    // Same iOS stale-hit-frame guard as Sign In above.
                    key={authError || socialAuthError ? 'email-code-after-error' : 'email-code'}
                    variant="outline"
                    onPress={() => {
                      setEmailCodeMode(true);
                      setEmailCodeSent(false);
                      setEmailCode('');
                      setEmailCodeError(null);
                      setSocialAuthError(null);
                      if (authError) resetError();
                      if (validateEmail(identifier.trim().toLowerCase())) {
                        setFieldErrors(prev => ({
                          ...prev,
                          identifier: 'Enter your email, then tap "Email me a sign-in code".',
                        }));
                        return;
                      }
                      void sendEmailCode();
                    }}
                    disabled={isSubmitting || emailCodeLoading}
                    accessibilityLabel="Email me a code"
                    accessibilityHint="We email you a code to sign in. No password needed."
                  >
                    Email me a code
                  </Button>
                  <Text className="text-xs text-center mt-2" style={{ color: theme.textSecondary }}>
                    No password? We&apos;ll email you a code to sign in.
                  </Text>
                </View>
              )}

              {Platform.OS === 'ios' && (
                <View style={{ marginTop: 12 }}>
                  <AppleAuthentication.AppleAuthenticationButton
                    buttonType={AppleAuthentication.AppleAuthenticationButtonType.SIGN_IN}
                    buttonStyle={AppleAuthentication.AppleAuthenticationButtonStyle.BLACK}
                    cornerRadius={8}
                    style={{ width: '100%', height: 44 }}
                    onPress={async () => {
                      setSocialAuthError(null);
                      setSocialAuthLoading(true);
                      socialLoginStartMsRef.current = Date.now();
                      let socialCorrelationId: string | undefined;
                      // Apple's own sheet (ERR_REQUEST_UNKNOWN comes from here,
                      // before any request) vs the Supabase token exchange
                      // (a 500 from /token surfaces as `unexpected_failure`).
                      let appleFailureStage: 'apple_prompt' | 'apple_token_exchange' =
                        'apple_prompt';
                      try {
                        console.log('[apple] Starting Apple sign-in');
                        const credential = await AppleAuthentication.signInAsync({
                          requestedScopes: [
                            AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
                            AppleAuthentication.AppleAuthenticationScope.EMAIL,
                          ],
                        });
                        if (!isSupabaseConfigured) {
                          setSocialAuthError('Authentication service is not configured.');
                          return;
                        }

                        console.log('[apple] Exchanging token with Supabase');
                        socialCorrelationId = generateCorrelationId('signin_apple');
                        const socialLoginStartMs = socialLoginStartMsRef.current ?? Date.now();
                        const identityToken = credential.identityToken;
                        if (!identityToken) {
                          setSocialAuthError('No Apple identity token received');
                          return;
                        }

                        appleFailureStage = 'apple_token_exchange';
                        posthogCapture('AUTH_ATTEMPT_STARTED', {
                          correlation_id: socialCorrelationId,
                          method: 'apple',
                        });
                        const { data, error } = await runStageWithTimeout(
                          'socialSignIn',
                          () =>
                            supabase.auth.signInWithIdToken({
                              provider: 'apple',
                              token: identityToken,
                            }),
                          socialCorrelationId
                        );

                        if (error) throw error;
                        if (data.session) {
                          // Two-factor accounts complete the challenge first.
                          if (assessSessionMfa(data.session) !== 'satisfied') {
                            navigateToMfa();
                            try {
                              markInitialNavigationDone();
                            } catch {}
                            return;
                          }
                          console.log('[apple] Sign-in successful, checking profile');

                          // Profile check to determine onboarding status
                          // Let Supabase SDK handle network timeouts and retry logic
                          try {
                            const { data: profile } = await runStageWithTimeout(
                              'profileCheck',
                              () =>
                                supabase
                                  .from('profiles')
                                  .select('username, onboarding_completed')
                                  .eq('id', data.session.user.id)
                                  .single(),
                              socialCorrelationId
                            );

                            // Check if user needs to complete onboarding
                            // User needs onboarding if:
                            // 1. No profile exists
                            // 2. Profile exists but has no username (incomplete)
                            // 3. Profile exists but onboarding_completed is not true (handles false, null, undefined)
                            if (
                              !profile ||
                              !profile.username ||
                              profile.onboarding_completed !== true
                            ) {
                              // Before redirecting, check the per-user AsyncStorage flag as a fallback.
                              if (
                                profile?.username &&
                                (await runStageWithTimeout(
                                  'localOnboardingCheck',
                                  () => hasLocalOnboardingFlag(data.session.user.id),
                                  socialCorrelationId
                                ))
                              ) {
                                console.log(
                                  '[apple] Supabase flag missing but local flag set — skipping onboarding'
                                );
                                await emitAuthLoginSuccess({
                                  correlationId: socialCorrelationId,
                                  userId: data.session.user.id,
                                  totalDurationMs: Date.now() - socialLoginStartMs,
                                  method: 'apple',
                                  destination: ROUTES.TABS.BOUNTY_APP,
                                  metadata: { reason: 'local_onboarding_flag' },
                                });
                                router.replace({
                                  pathname: ROUTES.TABS.BOUNTY_APP,
                                  params: { tab: 'bounty' },
                                });
                                try {
                                  markInitialNavigationDone();
                                } catch {}
                              } else {
                                console.log(
                                  '[apple] Profile incomplete or onboarding not completed, redirecting to onboarding',
                                  {
                                    hasUsername: !!profile?.username,
                                    onboardingCompleted: profile?.onboarding_completed,
                                  }
                                );
                                await emitAuthLoginSuccess({
                                  correlationId: socialCorrelationId,
                                  userId: data.session.user.id,
                                  totalDurationMs: Date.now() - socialLoginStartMs,
                                  method: 'apple',
                                  destination: '/onboarding',
                                  metadata: { reason: 'profile_incomplete' },
                                });
                                router.replace('/onboarding');
                                try {
                                  markInitialNavigationDone();
                                } catch {}
                              }
                            } else {
                              await emitAuthLoginSuccess({
                                correlationId: socialCorrelationId,
                                userId: data.session.user.id,
                                totalDurationMs: Date.now() - socialLoginStartMs,
                                method: 'apple',
                                destination: ROUTES.TABS.BOUNTY_APP,
                                metadata: { reason: 'profile_complete' },
                              });
                              router.replace({
                                pathname: ROUTES.TABS.BOUNTY_APP,
                                params: { tab: 'bounty' },
                              });
                              try {
                                markInitialNavigationDone();
                              } catch {}
                            }
                          } catch {
                            console.log(
                              '[apple] Profile check failed, proceeding to app. AuthProvider will sync.'
                            );
                            // On error, proceed to app - AuthProvider will handle profile sync
                            await emitAuthLoginSuccess({
                              correlationId: socialCorrelationId,
                              userId: data.session.user.id,
                              totalDurationMs: Date.now() - socialLoginStartMs,
                              method: 'apple',
                              destination: ROUTES.TABS.BOUNTY_APP,
                              metadata: { reason: 'profile_check_exception_fallback' },
                            });
                            router.replace({
                              pathname: ROUTES.TABS.BOUNTY_APP,
                              params: { tab: 'bounty' },
                            });
                            try {
                              markInitialNavigationDone();
                            } catch {}
                          }
                        }
                      } catch (e: any) {
                        if (e?.code !== APPLE_CANCELED_CODE) {
                          const timedOut = isTimeoutError(e) || e?.code === 'AUTH_STAGE_TIMEOUT';
                          setSocialAuthError(
                            timedOut
                              ? getAuthErrorMessage(e)
                              : socialAuthRetryMessage(
                                  'apple',
                                  appleFailureStage === 'apple_prompt' ? 'prompt' : 'token_exchange',
                                  e
                                )
                          );
                          console.error('[apple] Error:', e);
                          posthogCapture('AUTH_ATTEMPT_FAILED', {
                            correlation_id: socialCorrelationId ?? 'unknown',
                            method: 'apple',
                            error_code: e?.code ?? 'unknown',
                            failure_stage: appleFailureStage,
                            user_initiated: false,
                            ...describeAuthError(e),
                            outcome: timedOut ? 'timed_out' : 'rejected',
                          });
                        }
                      } finally {
                        setSocialAuthLoading(false);
                      }
                    }}
                  />
                  {socialAuthLoading && (
                    <View style={{ position: 'absolute', right: 16, top: 6 }}>
                      <ActivityIndicator color="#fff" />
                    </View>
                  )}
                </View>
              )}

              {/* Only render Google when it's actually configured for this build.
                  An unconfigured button is inert and, on web, exposes no
                  disabled/aria-disabled — assistive tech reads it as actionable. */}
              {isGoogleConfigured && (
                <TouchableOpacity
                  disabled={isSubmitting || (!request && !useNativeGoogle) || socialAuthLoading}
                  onPress={async () => {
                    setSocialAuthError(null);
                    setSocialAuthLoading(true);
                    socialLoginStartMsRef.current = Date.now();
                    // One id for the whole attempt, stashed in the ref so the
                    // `response` effect above (which fires later, once the
                    // prompt resolves) reuses it instead of minting its own.
                    const socialCorrelationId = generateCorrelationId('signin_google');
                    googleCorrelationIdRef.current = socialCorrelationId;
                    const promptKind = useNativeGoogle ? 'native' : 'browser';
                    posthogCapture('AUTH_ATTEMPT_STARTED', {
                      correlation_id: socialCorrelationId,
                      method: 'google',
                      stage: 'google_prompt',
                      prompt_kind: promptKind,
                    });
                    if (useNativeGoogle) {
                      const result = await signInWithNativeGoogle(webGoogleClientId);
                      if (result.type === 'success') {
                        await completeGoogleSignIn(result.idToken, 'native');
                        return;
                      }
                      setSocialAuthLoading(false);
                      if (result.type !== 'cancelled') {
                        setSocialAuthError(socialAuthRetryMessage('google', 'prompt', result));
                      }
                      posthogCapture('AUTH_ATTEMPT_FAILED', {
                        correlation_id: socialCorrelationId,
                        method: 'google',
                        error_code:
                          result.type === 'cancelled' ? 'google_prompt_cancelled' : result.code,
                        failure_stage: 'google_prompt',
                        prompt_kind: 'native',
                        user_initiated: result.type === 'cancelled',
                        ...(result.type === 'error'
                          ? describeAuthError({ message: result.message })
                          : {}),
                        outcome: result.type === 'cancelled' ? 'cancelled' : 'unavailable',
                      });
                      return;
                    }
                    try {
                      // Awaited so a throw from the native prompt surfaces here
                      // instead of becoming an unhandled rejection that leaves
                      // the spinner running forever with nothing on screen.
                      await promptAsync();
                    } catch (e: any) {
                      setSocialAuthLoading(false);
                      setSocialAuthError(getAuthErrorMessage(e));
                      posthogCapture('AUTH_ATTEMPT_FAILED', {
                        correlation_id: socialCorrelationId,
                        method: 'google',
                        error_code: e?.code ?? 'google_prompt_threw',
                        failure_stage: 'google_prompt',
                        prompt_kind: 'browser',
                        user_initiated: false,
                        outcome: 'rejected',
                      });
                    }
                  }}
                  className="w-full rounded py-3 items-center flex-row justify-center mt-2 bg-white"
                  accessibilityRole="button"
                  accessibilityLabel="Continue with Google"
                  accessibilityState={{
                    disabled: isSubmitting || (!request && !useNativeGoogle) || socialAuthLoading,
                  }}
                >
                  {socialAuthLoading ? (
                    <ActivityIndicator color="#000" />
                  ) : (
                    <>
                      <View style={{ marginRight: 8 }}>
                        <GoogleLogo size={18} />
                      </View>
                      <Text className="text-black font-medium">Continue with Google</Text>
                    </>
                  )}
                </TouchableOpacity>
              )}

              <TouchableOpacity
                onPress={() => router.push('/auth/sign-up-form')}
                accessibilityRole="button"
                accessibilityLabel="Create an account"
              >
                <Text className="text-center mt-6" style={{ color: theme.text }}>
                  New here? Create an account
                </Text>
              </TouchableOpacity>

              {/* A person who cannot get in can still reach a human: the
                  support chat works signed out (as a guest, with an email). */}
              <TouchableOpacity
                onPress={() => router.push({ pathname: '/support/contact', params: { entry: 'sign_in' } } as never)}
                accessibilityRole="button"
                accessibilityLabel="Trouble signing in? Message support"
                testID="sign-in-message-support"
              >
                <Text className="text-center mt-4" style={{ color: theme.textSecondary }}>
                  Trouble signing in? Message support
                </Text>
              </TouchableOpacity>

              <View className="flex-row justify-center mt-4 gap-3">
                <TouchableOpacity
                  onPress={() => router.push('/legal/terms')}
                  accessibilityRole="link"
                  accessibilityLabel="View Terms of Service"
                >
                  <Text className="text-xs underline" style={{ color: theme.textSecondary }}>
                    Terms of Service
                  </Text>
                </TouchableOpacity>
                <Text className="text-xs" style={{ color: theme.textDisabled }}>
                  ·
                </Text>
                <TouchableOpacity
                  onPress={() => router.push('/legal/privacy')}
                  accessibilityRole="link"
                  accessibilityLabel="View Privacy Policy"
                >
                  <Text className="text-xs underline" style={{ color: theme.textSecondary }}>
                    Privacy Policy
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
      </SafeAreaView>
    </AnimatedScreen>
  );
}
