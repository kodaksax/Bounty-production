import Constants from 'expo-constants';
import { API_BASE_URL } from 'lib/config/api';
import { analyticsService } from 'lib/services/analytics-service';
import { withdrawableAfterProps } from 'lib/services/wallet-balance-split';
import { failureEventProps, type FailureEventProps, type PaymentFlow } from 'lib/utils/stripe-error';
import { stripeSdk } from 'lib/services/stripe-sdk';
import { supabase } from 'lib/supabase';
import { logger } from 'lib/utils/error-logger';
import { Platform } from 'react-native';

/** Non-sensitive diagnostic snapshot attached to Apple Pay telemetry — never includes keys/tokens. */
function getDiagnosticContext(): Record<string, string | number | boolean | undefined> {
  return {
    platform: Platform.OS,
    appVersion: Constants.nativeAppVersion || Constants.expoConfig?.version || 'unknown',
    bundleIdentifier: (Constants.expoConfig as any)?.ios?.bundleIdentifier || 'unknown',
    // Whether initStripe() itself ran without throwing — does not by itself
    // confirm Apple Pay is usable, only that the native module loaded.
    sdkAvailable: stripeSdk.isSDKAvailable(),
    sdkInitError: stripeSdk.getApplePayInitError() ?? undefined,
  };
}

export interface ApplePayPaymentRequest {
  amount: number; // in dollars
  description: string;
  bountyId?: string;
  attemptId?: string;
  /**
   * Which money flow this Apple Pay charge pays for (payment_failed's
   * `flow`). Defaults to 'apple_pay', which means only "a caller that did
   * not say": pass the real flow.
   */
  flow?: PaymentFlow;
}

export interface ApplePayResult {
  success: boolean;
  /**
   * The payer authorized the charge but its result could not be verified
   * (Stripe still processing it, or the status unreadable). Not a failure:
   * the caller must not offer another charge until it is reconciled.
   */
  pending?: boolean;
  paymentIntentId?: string;
  error?: string;
  errorCode?: string;
  /** Structured reason for a failed (not cancelled) payment; same shape as payment_failed. */
  failure?: FailureEventProps;
}

/**
 * Window that collapses rapid re-taps of the same deposit into one Stripe
 * idempotency key. A confirm failure makes the user tap Pay again within
 * seconds (a duplicate $1.00 charge 17 seconds apart is the case that
 * motivated this), so the key must stay stable across that retry loop.
 * Kept short (60s) so legitimate back-to-back deposits are not blocked.
 */
const IDEMPOTENCY_WINDOW_MS = 60 * 1000;

/** PaymentIntent statuses that mean the charge will never complete. */
const TERMINAL_FAILURE_STATUSES = new Set(['requires_payment_method', 'canceled']);

/** Bounded status poll used after an indeterminate confirm error. */
const STATUS_POLL_MAX_ATTEMPTS = 4;
const STATUS_POLL_DELAY_MS = 1000;

/** Each backend call gives up after this long instead of spinning forever. */
const REQUEST_TIMEOUT_MS = 15_000;

/** What the intent's status says about the charge. */
type IntentOutcome = 'succeeded' | 'failed' | 'unknown';

/** fetch with a deadline; a timeout rejects like a dropped connection. */
async function fetchWithDeadline(url: string, init: RequestInit): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: abort.signal });
  } finally {
    clearTimeout(timer);
  }
}

class ApplePayService {
  /**
   * Check if Apple Pay is available on this device
   */
  async isAvailable(): Promise<boolean> {
    if (Platform.OS !== 'ios') {
      return false;
    }

    try {
      // Imported lazily (not statically) so web bundles never pull in the native
      // module — metro/webpack alias this specifier to stripe-mock.web.js for
      // platform === 'web' only, so on iOS this is the real SDK.
      // Deliberately NOT typed as `any`: the previous version guessed at
      // `isApplePaySupported`, which this SDK does not export, and the `any`
      // hid that from the compiler until it failed at runtime.
      const { isPlatformPaySupported } = await import('@stripe/stripe-react-native');
      // initStripe() must have run with a merchantIdentifier before the native
      // layer will report Apple Pay as usable. StripeProvider does this at app
      // mount, but await it explicitly rather than depending on mount ordering —
      // initialize() is memoized, so this is a no-op once done. Every sibling
      // service (payment-methods, connect) follows the same convention.
      await stripeSdk.initialize();
      const supported = await isPlatformPaySupported();
      if (!supported) {
        // Device-capable-but-unsupported is expected on iPads/simulators; log
        // at warning (not error) so this doesn't page anyone, but keep it
        // visible for correlating against a spike in tap-time failures.
        logger.warning('[ApplePay] isPlatformPaySupported() returned false', getDiagnosticContext());
      }
      return supported;
    } catch (error) {
      logger.error('[ApplePay] Error checking Apple Pay availability', {
        error: error instanceof Error ? error.message : String(error),
        ...getDiagnosticContext(),
      });
      return false;
    }
  }

  /**
   * Build the Stripe idempotency key for a deposit attempt.
   *
   * The key is derived from the user, the amount, and either a client-supplied
   * attemptId or a short time bucket — NOT from Date.now(). A per-timestamp key
   * gave every tap a new key and therefore a brand-new PaymentIntent, so a
   * second tap after a confirm error created a second charge. With this key,
   * re-taps of the same deposit inside one attempt/window share a key, so Stripe
   * returns the first PaymentIntent instead of charging again.
   *
   * The user scope prevents two people on the same device (or a missing user
   * id) from ever sharing a key. Without a user id we fall back to a unique
   * per-call key: no dedup, but no cross-user collision either.
   *
   * Callers should pass an attemptId held until the charge's outcome is known
   * (hooks/use-wallet-deposit does): the time bucket alone gives a retry after
   * the minute rolls over a new key, and so a second charge.
   */
  private generateIdempotencyKey(request: ApplePayPaymentRequest, userId?: string): string {
    const amountKey = Math.round(request.amount * 100);
    if (!userId) {
      return `apple_pay_${amountKey}_${Date.now()}`;
    }
    if (request.attemptId) {
      const safeAttemptId = request.attemptId.replace(/[^a-zA-Z0-9_-]/g, '');
      return `apple_pay_${userId}_${amountKey}_${safeAttemptId}`;
    }
    const bucket = Math.floor(Date.now() / IDEMPOTENCY_WINDOW_MS);
    return `apple_pay_${userId}_${amountKey}_${bucket}`;
  }

  /**
   * Ask the backend for the current PaymentIntent status. Returns true only
   * once the charge has succeeded, false while it is still pending, and the
   * terminal status so the caller can stop polling a dead intent.
   */
  private async fetchIntentStatus(
    paymentIntentId: string,
    token: string,
    bountyId?: string
  ): Promise<{ succeeded: boolean; status?: string }> {
    const response = await fetchWithDeadline(`${API_BASE_URL}/apple-pay/confirm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ paymentIntentId, bountyId }),
    });

    if (!response.ok) {
      throw new Error('Failed to read payment status');
    }

    const result = await response.json();
    return { succeeded: result.success === true, status: result.status };
  }

  /**
   * Poll the intent status after the sheet was authorized. Neither a non-cancel
   * error from the native confirm call nor an unreadable backend answer proves
   * the charge failed: the PaymentIntent may already be `succeeded` (for
   * example when the key was reused and the first tap already went through).
   * Only a terminal status is a failure; anything still open after the last
   * attempt is 'unknown', so the caller never reports a false failure that
   * invites a duplicate charge.
   */
  private async pollIntentOutcome(
    paymentIntentId: string,
    token: string,
    bountyId?: string
  ): Promise<IntentOutcome> {
    for (let attempt = 1; attempt <= STATUS_POLL_MAX_ATTEMPTS; attempt++) {
      try {
        const { succeeded, status } = await this.fetchIntentStatus(paymentIntentId, token, bountyId);
        if (succeeded) {
          return 'succeeded';
        }
        if (status && TERMINAL_FAILURE_STATUSES.has(status)) {
          return 'failed';
        }
      } catch (error) {
        console.warn(`[ApplePay] Status poll attempt ${attempt}/${STATUS_POLL_MAX_ATTEMPTS} failed:`, error);
      }

      if (attempt < STATUS_POLL_MAX_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, STATUS_POLL_DELAY_MS * attempt));
      }
    }
    return 'unknown';
  }

  /**
   * Retry helper for network requests
   */
  private async retryRequest<T>(
    fn: () => Promise<T>,
    maxRetries: number = 3,
    delayMs: number = 1000
  ): Promise<T> {
    let lastError: Error | undefined;
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (error) {
        lastError = error as Error;
        console.warn(`[ApplePay] Attempt ${attempt}/${maxRetries} failed:`, error);
        
        // Don't retry on certain errors
        if (error instanceof Error) {
          const errorMessage = error.message.toLowerCase();
          if (errorMessage.includes('unauthorized') || 
              errorMessage.includes('invalid') || 
              errorMessage.includes('cancelled')) {
            throw error;
          }
        }
        
        // Wait before retrying (exponential backoff)
        if (attempt < maxRetries) {
          await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
        }
      }
    }
    
    throw lastError || new Error('Request failed after retries');
  }

  /**
   * The charge was authorized but its result is unknown. Logged, not counted
   * as payment_failed: it is reconciled from Stripe's record (POST
   * /wallet/deposit credits it only once it has succeeded).
   */
  private pendingResult(paymentIntentId: string, errorCode?: string): ApplePayResult {
    logger.warning('[ApplePay] Payment outcome needs reconciliation', {
      paymentIntentId,
      errorCode,
      ...getDiagnosticContext(),
    });
    return {
      success: false,
      pending: true,
      paymentIntentId,
      error: "We couldn't confirm this payment yet. Check your wallet before trying again.",
      errorCode: 'payment_outcome_unknown',
    };
  }

  /**
   * Process payment with Apple Pay
   */
  async processPayment(request: ApplePayPaymentRequest, authToken?: string): Promise<ApplePayResult> {
    const flow: PaymentFlow = request.flow ?? 'apple_pay';
    try {
      await analyticsService.trackEvent('payment_initiated', {
        method: 'apple_pay',
        amount: request.amount,
        ...getDiagnosticContext(),
      });
    } catch {
      /* analytics is best-effort */
    }

    // Set once the sheet has been asked to confirm: from then on an exception
    // may hide a charge, so it is read back rather than reported as failed.
    let confirmStarted = false;
    let intentForPoll: { paymentIntentId: string; token: string } | null = null;

    try {
      const { token, userId } = await getAuthContext(authToken);
      const idempotencyKey = this.generateIdempotencyKey(request, userId);

      // Step 1: Create PaymentIntent on backend (with retry). Resending is
      // safe: the server passes the idempotency key to Stripe.
      const { clientSecret, paymentIntentId } = await this.retryRequest(async () => {
        const endpoint = `${API_BASE_URL}/apple-pay/payment-intent`
        const response = await fetchWithDeadline(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
          },
          body: JSON.stringify({
            amountCents: Math.round(request.amount * 100),
            bountyId: request.bountyId,
            description: request.description,
            idempotencyKey,
          }),
        });

        if (!response.ok) {
          const error = await response.json();
          throw new Error(error.error || 'Failed to create payment intent');
        }

        return await response.json();
      }, 3, 1000);

      // Step 2: Present the Apple Pay sheet AND confirm the PaymentIntent.
      // This is a single native call: confirmPlatformPayPayment presents the
      // sheet and confirms on authorization. It replaces the legacy two-step
      // presentApplePay() -> confirmApplePayPayment() pair, which Stripe removed
      // from this SDK entirely (see docs/payments/APPLE_PAY_PRODUCTION_FAILURE_REPORT.md).
      const { confirmPlatformPayPayment, PlatformPay, PlatformPayError } = await import(
        '@stripe/stripe-react-native'
      );
      // Same reason as in isAvailable(): without a merchantIdentifier registered
      // via initStripe(), PassKit rejects the sheet at the native layer with no
      // JS-visible error. Idempotent.
      await stripeSdk.initialize();

      intentForPoll = { paymentIntentId, token };
      confirmStarted = true;
      const { error: confirmError } = await confirmPlatformPayPayment(clientSecret, {
        applePay: {
          merchantCountryCode: 'US',
          currencyCode: 'USD',
          cartItems: [
            {
              paymentType: PlatformPay.PaymentType.Immediate,
              label: request.description,
              amount: request.amount.toFixed(2),
            },
          ],
          // Shipping fields are intentionally omitted: requesting PostalAddress
          // for shipping obliges us to implement PlatformPayButton's
          // onShippingContactSelected callback, and this is not a shipped good.
          requiredBillingContactFields: [PlatformPay.ContactField.PostalAddress],
        },
      });

      let outcome: IntentOutcome;
      let failureMessage: string | undefined;
      let failureCode: string | undefined;

      if (confirmError) {
        // Dismissing the sheet is a normal user action, not a fault — return
        // before logging at error level or emitting a payment_failed event, so
        // cancellations don't inflate the failure rate. The SDK reports this as
        // a single canonical enum value, so no case-variant list is needed.
        if (confirmError.code === PlatformPayError.Canceled) {
          return {
            success: false,
            error: 'Payment cancelled by user',
            errorCode: 'cancelled',
          };
        }

        // A non-cancel confirm error is INDETERMINATE, not a failure. The
        // charge may already have gone through — for example the idempotency
        // key was reused and the PaymentIntent is already `succeeded`, which
        // makes the native confirm call reject. Reporting failure here is what
        // invited the re-tap that double-charged, so poll the intent status
        // before deciding.
        logger.warning('[ApplePay] Confirm returned an error; polling intent status before failing', {
          errorCode: confirmError.code,
          ...getDiagnosticContext(),
        });
        outcome = await this.pollIntentOutcome(paymentIntentId, token, request.bountyId);
        failureMessage = confirmError.message;
        failureCode = confirmError.code;
      } else {
        // Step 3: Verify payment on backend. A clean confirm followed by an
        // unreadable or still-processing status is not a failure either.
        outcome = await this.pollIntentOutcome(paymentIntentId, token, request.bountyId);
      }

      if (outcome === 'unknown') {
        return this.pendingResult(paymentIntentId, failureCode);
      }

      if (outcome === 'succeeded') {
        try {
          await analyticsService.trackEvent('payment_completed', {
            method: 'apple_pay',
            amount: request.amount,
            ...getDiagnosticContext(),
            ...(await withdrawableAfterProps()),
          });
        } catch {
          /* analytics is best-effort */
        }
        return {
          success: true,
          paymentIntentId,
        };
      } else {
        logger.error('[ApplePay] Payment did not complete', {
          errorCode: failureCode,
          ...getDiagnosticContext(),
        });
        const failure = {
          ...failureEventProps(confirmError ?? failureMessage, {
            flow,
            fallbackCode: 'backend_not_succeeded',
            paymentMethodType: 'apple_pay',
          }),
          payment_intent_id: paymentIntentId,
        };
        try {
          await analyticsService.trackEvent('payment_failed', {
            method: 'apple_pay',
            stage: confirmError ? 'confirm' : 'backend_confirm',
            ...failure,
            ...getDiagnosticContext(),
          });
        } catch {
          /* analytics is best-effort */
        }
        return {
          success: false,
          error: failureMessage || 'Payment confirmation failed',
          errorCode: failure.code ?? failureCode,
          failure,
        };
      }

    } catch (error) {
      // The native confirm call itself threw: the payer may have authorized
      // the charge, so read the intent back before calling it a failure.
      if (confirmStarted && intentForPoll) {
        const outcome = await this.pollIntentOutcome(
          intentForPoll.paymentIntentId,
          intentForPoll.token,
          request.bountyId
        );
        if (outcome === 'succeeded') {
          return { success: true, paymentIntentId: intentForPoll.paymentIntentId };
        }
        if (outcome === 'unknown') {
          return this.pendingResult(intentForPoll.paymentIntentId, 'confirm_threw');
        }
      }
      logger.error('[ApplePay] Payment error', {
        error: error instanceof Error ? error.message : String(error),
        ...getDiagnosticContext(),
      });
      try {
        await analyticsService.trackEvent('payment_failed', {
          method: 'apple_pay',
          stage: 'unhandled',
          ...failureEventProps(error, { flow, paymentMethodType: 'apple_pay' }),
          ...getDiagnosticContext(),
        });
      } catch {
        /* analytics is best-effort */
      }
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        failure: failureEventProps(error, { flow, paymentMethodType: 'apple_pay' }),
      };
    }
  }
}

// Export singleton
export const applePayService = new ApplePayService();

// Read the auth token and user id from the Supabase session. The user id scopes
// the idempotency key so a reused key can never map one user's tap onto another
// user's PaymentIntent. A caller-supplied token still wins for the token itself.
async function getAuthContext(authToken?: string): Promise<{ token: string; userId?: string }> {
  try {
    // supabase.auth.getSession() returns { data: { session } }
    const { data } = await supabase.auth.getSession();
    const session = (data as any)?.session ?? (data as any);
    return {
      token: authToken || session?.access_token || '',
      userId: session?.user?.id,
    };
  } catch (err) {
    console.error('[ApplePay] failed to read auth context from supabase storage', err);
    return { token: authToken || '' };
  }
}

// Note: API_BASE_URL is provided by lib/config/api