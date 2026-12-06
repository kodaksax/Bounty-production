/**
 * Shows an AppError to the user, following one set of rules so the same
 * failure looks the same on every screen:
 *
 *  - inline     Validation. The screen renders `error.message` next to the
 *               field; call presentError only when no field applies.
 *  - toast      A failed action the user can simply repeat (network, server,
 *               rate limit, conflict). With `onRetry`, the toast carries a
 *               "Try again" button. Non-blocking.
 *  - dialog     Only when the user must decide before continuing: an unknown
 *               outcome (did the payment go through?) or an expired session.
 *               react-native-web's Alert.alert does nothing, so web gets the
 *               toast instead.
 *  - banner /   A screen whose main content failed to load renders
 *    full screen  ErrorBanner or ErrorState itself, with its own retry;
 *               presentError is for actions, not loads.
 *  - nothing    The user cancelled. Not an error.
 *
 * presentError also reports the error (lib/services/monitoring.ts), so a
 * caller does both with one call.
 */
import { Alert, Platform } from 'react-native';

import { reportError, type RecoveryOutcome } from '../services/monitoring';
import { showToast } from '../toast';
import { normalizeError, type AppError, type ErrorContext } from './app-error';

export interface PresentErrorOptions {
  /** Repeats the failed action. Offered only when the error is retryable. */
  onRetry?: () => void;
  /** Opens a screen where the user can see the real state (wallet, job). */
  onCheckStatus?: () => void;
  /** Overrides the default "go to sign in" for expired sessions. */
  onSignIn?: () => void;
  /** Route or component name for the report. */
  screen?: string;
  /** Skip reporting when the caller already did. */
  report?: boolean;
}

function goToSignIn() {
  try {
    // Required lazily so this module stays usable from services and tests.
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const { router } = require('expo-router');
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const { ROUTES } = require('../routes');
    router.push(ROUTES.AUTH.SIGN_IN);
  } catch {
    // navigation unavailable (tests, early startup): the message still showed
  }
}

function recoveryFor(error: AppError, options: PresentErrorOptions): RecoveryOutcome {
  if (error.outcome === 'unknown') return 'status_check_offered';
  if (error.category === 'authentication') return 'redirected_to_sign_in';
  if (error.retryable && options.onRetry) return 'retry_offered';
  return 'none';
}

export function presentError(error: AppError, options: PresentErrorOptions = {}): void {
  if (error.outcome === 'cancelled') return;

  if (options.report !== false) {
    reportError(error, { screen: options.screen, recovery: recoveryFor(error, options) });
  }

  const canDialog = Platform.OS !== 'web';

  if (error.outcome === 'unknown') {
    const check = options.onCheckStatus;
    if (canDialog) {
      Alert.alert(error.title, error.message, [
        ...(check ? [{ text: error.action ?? 'Check status', onPress: check }] : []),
        { text: 'OK', style: 'cancel' as const },
      ]);
    } else {
      showToast({
        message: error.message,
        tone: 'error',
        ...(check ? { action: { label: error.action ?? 'Check status', onPress: check } } : {}),
      });
    }
    return;
  }

  if (error.category === 'authentication') {
    const signIn = options.onSignIn ?? goToSignIn;
    if (canDialog) {
      Alert.alert('Signed out', error.message, [{ text: 'Sign in', onPress: signIn }]);
    } else {
      showToast({ message: error.message, tone: 'error', action: { label: 'Sign in', onPress: signIn } });
    }
    return;
  }

  showToast({
    message: error.message,
    tone: 'error',
    ...(error.retryable && options.onRetry
      ? { action: { label: 'Try again', onPress: options.onRetry } }
      : {}),
  });
}

/**
 * The one call most catch blocks need: normalize, report, show. Returns the
 * AppError so the caller can also render it inline or keep it in state.
 */
export function handleError(
  error: unknown,
  ctx: ErrorContext,
  options: PresentErrorOptions = {}
): AppError {
  const appError = normalizeError(error, ctx);
  presentError(appError, options);
  return appError;
}
