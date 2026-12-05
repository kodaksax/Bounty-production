/**
 * Stripe service — thin barrel/facade that delegates to focused sub-services.
 *
 * Historically this file was a ~2,400-line god-class handling SDK init,
 * PaymentIntents, SetupIntents, payment methods, escrow, Apple Pay, and
 * Stripe Connect. It has been split into focused modules:
 *
 *  - `stripe-sdk.ts`                — native SDK singleton (init, keys)
 *  - `stripe-internal.ts`           — shared helpers (invokePayments,
 *                                     handleStripeError, map helpers, types)
 *  - `escrow-service.ts`            — manual-capture PaymentIntent escrow
 *  - `payment-methods-service.ts`   — SetupIntents, save/list/remove cards
 *  - `connect-service.ts`           — Stripe Connect / hunter accounts
 *
 * This module keeps two responsibilities only:
 *  1. Re-exporting the shared types and the sub-service singletons for
 *     consumers that imported them from here historically.
 *  2. Exposing the legacy `stripeService` singleton whose methods delegate
 *     to the sub-services, preserving the full public API (initialize(),
 *     createPaymentIntent(), confirmPayment(), Apple Pay helpers, etc.).
 *
 * Prefer importing `escrowService`, `paymentMethodsService`, or
 * `connectService` directly in new code.
 */
import { Platform } from 'react-native';
import { logger } from '../utils/error-logger';
import { analyticsService } from './analytics-service';
import {
  failureEventProps,
  failureFromLastPaymentError,
  getPaymentIntentIdFromClientSecret,
  type FailureEventProps,
  type PaymentFlow,
  type PaymentMethodTypeTag,
} from '../utils/stripe-error';
import { connectService } from './connect-service';
import { escrowService } from './escrow-service';
import {
  completePaymentAttempt,
  checkDuplicatePayment,
  generateIdempotencyKey,
  generateStripeIdempotencyKey,
  logPaymentError,
  parsePaymentError,
  recordPaymentAttempt,
  withPaymentRetry,
} from './payment-error-handler';
import {
  BLOCKED_CARD_MESSAGE,
  blockPaymentMethod,
  findBlockedPaymentMethod,
  isBlockingDecline,
  trackRetryBlocked,
  type BlockablePaymentMethod,
} from './payment-method-block';
import { paymentMethodsService } from './payment-methods-service';
import { performanceService } from './performance-service';
import {
  handleStripeError,
  invokePayments,
  mapPaymentIntentStatus,
  validateCardNumber as validateCardNumberFn,
} from './stripe-internal';
import { stripeSdk, sdkUnavailableError } from './stripe-sdk';

// Type-only imports for method signatures below (duplicates what we re-export,
// but imports must come before any `export ... from` statements).
import type {
  CreatePaymentMethodData,
  StripeConnectAccountResponse,
  StripeConnectVerificationResponse,
  StripeError,
  StripeEscrowCreateResponse,
  StripeEscrowRefundResponse,
  StripeEscrowReleaseResponse,
  StripePaymentIntent,
  StripePaymentMethod,
  StripeSetupIntent,
} from './stripe-internal';

// ─── Re-export shared types ────────────────────────────────────────────────
export type {
  CreatePaymentMethodData,
  PaymentConfirmationResult,
  StripeConnectAccountLinkResponse,
  StripeConnectAccountResponse,
  StripeConnectVerificationResponse,
  StripeError,
  StripeEscrowCreateResponse,
  StripeEscrowRefundResponse,
  StripeEscrowReleaseResponse,
  StripePaymentIntent,
  StripePaymentMethod,
  StripeSetupIntent,
} from './stripe-internal';

// ─── Re-export focused sub-service singletons ──────────────────────────────
export { connectService } from './connect-service';
export { escrowService } from './escrow-service';
export { paymentMethodsService } from './payment-methods-service';

/** How a Payment Sheet charge ended. `failure` is set exactly when outcome is 'failed'. */
export interface PaymentSheetPayResult {
  outcome: 'succeeded' | 'cancelled' | 'failed' | 'pending';
  paymentIntentId?: string;
  failure?: FailureEventProps;
}

/**
 * Code of the error confirmPayment throws when a confirmation may have reached
 * Stripe and the PaymentIntent could not be read back. The card may or may
 * not have been charged: callers treat it as pending, never as a decline, and
 * never start another charge for the same money until it is reconciled.
 */
export const PAYMENT_OUTCOME_UNKNOWN = 'payment_outcome_unknown';

export function paymentOutcomeUnknownError(paymentIntentId?: string) {
  return {
    type: 'api_error',
    code: PAYMENT_OUTCOME_UNKNOWN,
    message: "We couldn't confirm this payment yet. Check your wallet before trying again.",
    retryable: false,
    ...(paymentIntentId ? { payment_intent_id: paymentIntentId } : {}),
  };
}

export function isPaymentOutcomeUnknown(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === PAYMENT_OUTCOME_UNKNOWN;
}

/** PaymentIntent statuses that mean no money moved and none will. */
const NO_CHARGE_STATUSES = new Set<StripePaymentIntent['status']>(['requires_payment_method', 'canceled']);

/**
 * Stripe codes that say nothing about whether this intent was charged.
 * payment_intent_unexpected_state is what re-confirming an intent that
 * already succeeded returns.
 */
const INDETERMINATE_CONFIRM_CODES = new Set(['payment_intent_unexpected_state']);

/** The Stripe React Native SDK's own error enum: not a Stripe answer. */
const SDK_ERROR_ENUM = new Set(['failed', 'unknown', 'timeout']);

/**
 * True when a confirm error is Stripe's own answer that this attempt was not
 * charged: a decline, an error carrying a real Stripe code, or the payer
 * cancelling. Transport failures, empty results and the SDK's bare 'Failed'
 * are not: the confirmation may have gone through.
 */
function isDefinitiveConfirmFailure(error: unknown): boolean {
  const e = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
  const code = typeof e.code === 'string' ? e.code : '';
  if (code.toLowerCase() === 'canceled') return true;
  if (typeof e.decline_code === 'string' && e.decline_code) return true;
  if (e.type === 'api_connection_error' || INDETERMINATE_CONFIRM_CODES.has(code)) return false;
  return !!code && !SDK_ERROR_ENUM.has(code.toLowerCase());
}

/**
 * Legacy facade for existing callers. Methods delegate to the focused
 * sub-services. Prefer importing `escrowService`, `paymentMethodsService`,
 * or `connectService` directly in new code.
 */
class StripeService {
  // ── SDK lifecycle (delegates to stripeSdk singleton) ─────────────────────

  async initialize(): Promise<void> {
    return stripeSdk.initialize();
  }

  getStripeSDK(): any {
    return stripeSdk.getSDK();
  }

  isSDKAvailable(): boolean {
    return stripeSdk.isSDKAvailable();
  }

  getKeyMode(key: string): 'test' | 'live' | 'unknown' {
    return stripeSdk.getKeyMode(key);
  }

  getPublishableKeyMode(): 'test' | 'live' | 'unknown' {
    return stripeSdk.getPublishableKeyMode();
  }

  // ── Payment-methods / SetupIntents (delegates to paymentMethodsService) ──

  async createPaymentMethod(cardData: CreatePaymentMethodData): Promise<StripePaymentMethod> {
    return paymentMethodsService.createPaymentMethod(cardData);
  }

  async listPaymentMethods(authToken?: string): Promise<StripePaymentMethod[]> {
    return paymentMethodsService.listPaymentMethods(authToken);
  }

  async detachPaymentMethod(paymentMethodId: string, authToken?: string): Promise<void> {
    return paymentMethodsService.detachPaymentMethod(paymentMethodId, authToken);
  }

  async attachPaymentMethod(
    paymentMethodId: string,
    authToken?: string
  ): Promise<StripePaymentMethod> {
    return paymentMethodsService.attachPaymentMethod(paymentMethodId, authToken);
  }

  async createSetupIntent(authToken?: string): Promise<StripeSetupIntent> {
    return paymentMethodsService.createSetupIntent(authToken);
  }

  async confirmSetupIntent(clientSecret: string): Promise<{
    success: boolean;
    paymentMethodId?: string;
    error?: StripeError;
  }> {
    return paymentMethodsService.confirmSetupIntent(clientSecret);
  }

  /**
   * Link a US bank account using Stripe Financial Connections.
   * See `paymentMethodsService.linkBankWithFinancialConnections` for details.
   */
  async linkBankWithFinancialConnections(
    authToken: string,
    options?: { setAsDefault?: boolean }
  ): Promise<StripePaymentMethod[]> {
    return paymentMethodsService.linkBankWithFinancialConnections(authToken, options);
  }

  /**
   * Initiate an ACH deposit using a previously linked us_bank_account method.
   * See `paymentMethodsService.createAchDeposit` for details.
   */
  async createAchDeposit(
    params: {
      amount: number;
      paymentMethodId: string;
      currency?: string;
      metadata?: Record<string, string>;
    },
    authToken: string
  ) {
    return paymentMethodsService.createAchDeposit(params, authToken);
  }

  // ── Escrow (delegates to escrowService) ──────────────────────────────────

  async createEscrow(
    params: {
      bountyId: string;
      amount: number;
      posterId: string;
      hunterId: string;
      currency?: string;
    },
    authToken?: string
  ): Promise<StripeEscrowCreateResponse> {
    return escrowService.createEscrow(params, authToken);
  }

  async releaseEscrow(
    escrowId: string,
    authToken?: string
  ): Promise<StripeEscrowReleaseResponse> {
    return escrowService.releaseEscrow(escrowId, authToken);
  }

  async refundEscrow(escrowId: string, authToken?: string): Promise<StripeEscrowRefundResponse> {
    return escrowService.refundEscrow(escrowId, authToken);
  }

  // ── Stripe Connect (delegates to connectService) ─────────────────────────

  async createConnectAccount(
    userId: string,
    email: string,
    authToken?: string
  ): Promise<StripeConnectAccountResponse> {
    return connectService.createConnectAccount(userId, email, authToken);
  }

  async createConnectAccountLink(accountId: string, authToken?: string): Promise<string> {
    return connectService.createConnectAccountLink(accountId, authToken);
  }

  async verifyConnectAccount(
    accountId: string,
    authToken?: string
  ): Promise<StripeConnectVerificationResponse> {
    return connectService.verifyConnectAccount(accountId, authToken);
  }

  // ── PaymentIntent flows (kept here — SDK-bound payment confirmation) ─────

  /**
   * Create a PaymentIntent via the backend API.
   *
   * NOTE: This method uses retries for reliability but is NOT idempotent.
   * If the backend doesn't use idempotency keys, retries could create duplicate
   * PaymentIntents. For critical payment flows, use createPaymentIntentSecure()
   * which includes built-in idempotency protection.
   *
   * @deprecated Use createPaymentIntentSecure() for all new payment flows.
   */
  async createPaymentIntent(
    amount: number,
    currency: string = 'usd',
    authToken: string | undefined,
    idempotencyKey: string | undefined,
    options: {
      /** Which money flow this charge pays for; payment_failed's `flow`. */
      flow: PaymentFlow;
      /** Ask the server for a customer ephemeral key (Payment Sheet saved cards). */
      includeEphemeralKey?: boolean;
      /** How this intent will be paid; tags payment_initiated/payment_failed. */
      paymentMethodType?: PaymentMethodTypeTag;
    }
  ): Promise<StripePaymentIntent> {
    const paymentMethodType = options.paymentMethodType ?? 'card';
    const { flow } = options;
    performanceService.startMeasurement('payment_initiate', 'payment_process', {
      amount,
      currency,
    });

    try {
      await stripeSdk.initialize();

      // Validate amount before sending to backend
      if (amount <= 0) {
        throw {
          type: 'validation_error',
          code: 'invalid_amount',
          message: 'Amount must be positive',
        };
      }

      const { clientSecret, paymentIntentId, customerId, ephemeralKey } = await invokePayments<{
        clientSecret: string;
        paymentIntentId: string;
        customerId?: string;
        ephemeralKey?: string;
      }>('payments/create-payment-intent', {
        body: {
          amountCents: Math.round(amount * 100),
          currency,
          metadata: { purpose: 'wallet_deposit' },
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(options.includeEphemeralKey ? { includeEphemeralKey: true } : {}),
        },
        ...(authToken ? { accessToken: authToken } : {}),
      });

      const paymentIntent: StripePaymentIntent = {
        id: paymentIntentId,
        client_secret: clientSecret,
        amount: Math.round(amount * 100),
        currency,
        status: 'requires_payment_method',
        // An older server simply omits these; the sheet then works without
        // listing saved cards.
        ...(customerId && ephemeralKey ? { customerId, ephemeralKey } : {}),
      };

      // Track payment initiated
      await analyticsService.trackEvent('payment_initiated', {
        amount,
        currency,
        paymentIntentId: paymentIntent.id,
        payment_method_type: paymentMethodType,
      });

      await performanceService.endMeasurement('payment_initiate', {
        success: true,
        amount,
      });

      return paymentIntent;
    } catch (error) {
      logger.error('[StripeService] Error creating payment intent:', { error });

      await analyticsService.trackEvent('payment_failed', {
        amount,
        currency,
        ...failureEventProps(error, { flow, paymentMethodType }),
        stage: 'initiate',
      });

      await performanceService.endMeasurement('payment_initiate', {
        success: false,
        error: String(error),
      });

      throw handleStripeError(error);
    }
  }

  /**
   * Confirm a payment using the Stripe SDK. Handles 3D Secure authentication
   * when required. Notifies the backend after successful confirmation.
   *
   * When the SDK reports an error the intent is read back before deciding
   * (see settleConfirmError): the returned status may then be 'processing'
   * or 'requires_capture', and an unreadable result throws
   * PAYMENT_OUTCOME_UNKNOWN rather than a decline.
   */
  async confirmPayment(
    paymentIntentClientSecret: string,
    paymentMethodId: string,
    authToken: string | undefined,
    /** Which money flow this charge pays for; payment_failed's `flow`. */
    flow: PaymentFlow
  ): Promise<StripePaymentIntent> {
    performanceService.startMeasurement('payment_confirm', 'payment_process', {
      paymentMethodId,
    });

    try {
      await stripeSdk.initialize();

      const sdk = stripeSdk.getSDK();
      let paymentIntent: StripePaymentIntent;

      // Try to use the native Stripe SDK for confirmation (handles 3DS)
      if (sdk?.confirmPayment) {
        try {
          paymentIntent = await this.confirmWithSdk(sdk, paymentIntentClientSecret, paymentMethodId);
        } catch (confirmError) {
          // An error is not proof that nothing was charged: the response can be
          // lost after Stripe took the money. Stripe's own record decides.
          paymentIntent = await this.settleConfirmError(paymentIntentClientSecret, confirmError);
        }
      } else if (!__DEV__) {
        // Nothing can be confirmed without the SDK, so nothing was charged.
        // Never report a payment that did not happen.
        throw sdkUnavailableError();
      } else {
        // Development only (web, tests): simulate a confirmed payment.
        paymentIntent = {
          id: paymentIntentClientSecret.split('_secret_')[0],
          client_secret: paymentIntentClientSecret,
          amount: 0,
          currency: 'usd',
          status: 'succeeded',
        };

        // Simulate processing time
        await new Promise(resolve => setTimeout(resolve, 1500));
      }

      if (paymentIntent.status === 'succeeded') {
        // Notify backend about the successful payment confirmation
        // This ensures the backend is aware of 3DS authentication completion
        try {
          const paymentIntentId = paymentIntentClientSecret.split('_secret_')[0];
          await invokePayments('payments/confirm', {
            body: { paymentIntentId, paymentMethodId } as Record<string, unknown>,
          });
        } catch (backendError) {
          // Log but don't fail - the webhook will handle the actual balance update
          logger.error('[StripeService] Failed to notify backend of confirmation:', {
            error: backendError,
          });
        }

        // Track payment completed
        await analyticsService.trackEvent('payment_completed', {
          paymentIntentId: paymentIntent.id,
          paymentMethodId,
          amount: paymentIntent.amount / 100,
          currency: paymentIntent.currency,
        });

        // Increment user property for payments
        await analyticsService.incrementUserProperty('payments_completed');
      }

      await performanceService.endMeasurement('payment_confirm', {
        success: paymentIntent.status === 'succeeded',
        paymentIntentId: paymentIntent.id,
        status: paymentIntent.status,
      });

      return paymentIntent;
    } catch (error) {
      logger.error('[StripeService] Error confirming payment:', { error });

      // An unknown outcome is not a failure: it is reconciled from Stripe's
      // record later, and counting it here would report charges as declines.
      if (!isPaymentOutcomeUnknown(error)) {
        await analyticsService.trackEvent('payment_failed', {
          paymentMethodId,
          payment_intent_id: getPaymentIntentIdFromClientSecret(paymentIntentClientSecret),
          ...failureEventProps(error, 'unknown', 'card'),
          stage: 'confirm',
        });
      }
      await analyticsService.trackEvent('payment_failed', {
        paymentMethodId,
        payment_intent_id: getPaymentIntentIdFromClientSecret(paymentIntentClientSecret),
        ...failureEventProps(error, { flow, paymentMethodType: 'card' }),
        stage: 'confirm',
      });

      await performanceService.endMeasurement('payment_confirm', {
        success: false,
        error: String(error),
      });

      throw handleStripeError(error);
    }
  }

  /**
   * One confirmation through the native SDK, including the 3-D Secure step.
   * Throws the SDK's error as a Stripe-shaped object.
   */
  private async confirmWithSdk(
    sdk: any,
    paymentIntentClientSecret: string,
    paymentMethodId: string
  ): Promise<StripePaymentIntent> {
    let paymentIntent: StripePaymentIntent;
    const { paymentIntent: confirmedIntent, error } = await sdk.confirmPayment(
      paymentIntentClientSecret,
      {
        paymentMethodType: 'Card',
        paymentMethodData: {
          paymentMethodId,
        },
      }
    );

    if (error) {
      // Handle specific error cases
      if (error.code === 'Canceled') {
        throw {
          type: 'card_error',
          code: 'canceled',
          message: 'Payment was cancelled',
        };
      }
      // `error.code` is the SDK's enum ('Failed'); the Stripe code is
      // `stripeErrorCode`. Rethrowing only `code` is what made
      // payment_failed say "Failed" whenever there was no decline code.
      throw {
        type: error.type || 'card_error',
        code: error.stripeErrorCode || error.code,
        sdk_code: error.code,
        decline_code: error.declineCode,
        message: error.message || 'Payment confirmation failed',
      };
    }

    if (confirmedIntent) {
      paymentIntent = {
        id: confirmedIntent.id,
        client_secret: paymentIntentClientSecret,
        amount: confirmedIntent.amount,
        currency: confirmedIntent.currency,
        status: mapPaymentIntentStatus(confirmedIntent.status),
      };
    } else {
      throw {
        type: 'api_error',
        code: 'unknown',
        message: 'Payment confirmation returned empty result',
      };
    }

    // Handle requires_action status (3D Secure)
    if (paymentIntent.status === 'requires_action') {
      // The SDK should have already handled 3DS if native SDK is available
      // If we get here in fallback mode, we need to handle it manually
      if (!sdk?.handleNextAction) {
        throw {
          type: 'card_error',
          code: 'authentication_required',
          message: 'Additional authentication required. Please try again in a supported browser.',
        };
      }

      const { paymentIntent: handledIntent, error: actionError } =
        await sdk.handleNextAction(paymentIntentClientSecret);

      if (actionError) {
        throw {
          type: 'card_error',
          code: actionError.code || 'authentication_failed',
          message: actionError.message || 'Authentication failed',
        };
      }

      if (handledIntent) {
        paymentIntent = {
          id: handledIntent.id,
          client_secret: paymentIntentClientSecret,
          amount: handledIntent.amount,
          currency: handledIntent.currency,
          status: mapPaymentIntentStatus(handledIntent.status),
        };
      }
    }

    return paymentIntent;
  }

  /**
   * Decides a confirmation that errored from the PaymentIntent itself, the
   * way payWithPaymentSheet does. Never confirms again: a second confirm of
   * an intent that already succeeded only answers
   * payment_intent_unexpected_state.
   *   succeeded / still in progress  -> returns the intent with that status
   *   requires_payment_method / canceled -> throws the decline Stripe recorded
   *   unreadable -> throws the SDK's decline when it is one, otherwise
   *                 PAYMENT_OUTCOME_UNKNOWN
   */
  private async settleConfirmError(
    paymentIntentClientSecret: string,
    confirmError: unknown
  ): Promise<StripePaymentIntent> {
    const paymentIntentId =
      getPaymentIntentIdFromClientSecret(paymentIntentClientSecret) ??
      paymentIntentClientSecret.split('_secret_')[0];
    const retrieved = await this.readLastPaymentFailure(
      paymentIntentClientSecret,
      paymentIntentId,
      'card'
    );
    const status = retrieved?.status;

    if (status && !NO_CHARGE_STATUSES.has(status)) {
      logger.warning('[StripeService] Card confirm errored; using the intent status Stripe reports', {
        paymentIntentId,
        status,
      });
      return {
        id: paymentIntentId,
        client_secret: paymentIntentClientSecret,
        amount: retrieved?.amount ?? 0,
        currency: retrieved?.currency ?? 'usd',
        status,
      };
    }

    if (status) {
      // Stripe says no money moved. Prefer the decline it recorded on the
      // intent over whatever the SDK relayed.
      const recorded = retrieved?.failure;
      if (recorded) {
        throw {
          type: recorded.type ?? 'card_error',
          code: recorded.code ?? recorded.error_code,
          ...(recorded.decline_code ? { decline_code: recorded.decline_code } : {}),
          ...((confirmError as { sdk_code?: string } | null)?.sdk_code
            ? { sdk_code: (confirmError as { sdk_code?: string }).sdk_code }
            : {}),
          message: recorded.error_message,
        };
      }
      throw confirmError;
    }

    if (isDefinitiveConfirmFailure(confirmError)) throw confirmError;

    logger.warning('[StripeService] Card confirm outcome needs reconciliation', { paymentIntentId });
    throw paymentOutcomeUnknownError(paymentIntentId);
  }

  /**
   * Present the Stripe Payment Sheet for a streamlined checkout experience.
   */
  async presentPaymentSheet(
    clientSecret: string,
    customer?: { customerId?: string; ephemeralKey?: string }
  ): Promise<{
    success: boolean;
    error?: StripeError & { decline_code?: string; sdk_code?: string };
  }> {
    try {
      await stripeSdk.initialize();

      const sdk = stripeSdk.getSDK();
      if (!sdk?.initPaymentSheet || !sdk?.presentPaymentSheet) {
        // Fallback for non-native environments
        return {
          success: false,
          error: {
            type: 'api_error',
            code: 'not_supported',
            message: 'Payment sheet is not available. Please use the card form.',
          },
        };
      }

      // Initialize the payment sheet
      const { DEEP_LINK_SCHEME } = await import('../config/app');
      const { error: initError } = await sdk.initPaymentSheet({
        paymentIntentClientSecret: clientSecret,
        merchantDisplayName: 'Bounty',
        // With the customer's ephemeral key the sheet lists their saved cards
        // first, so a returning payer is one tap from paying.
        ...(customer?.customerId && customer.ephemeralKey
          ? {
              customerId: customer.customerId,
              customerEphemeralKeySecret: customer.ephemeralKey,
            }
          : {}),
        // Cards and wallets only: a delayed method such as a bank debit would
        // "succeed" here while the money is still days away.
        allowsDelayedPaymentMethods: false,
        style: 'automatic',
        googlePay: {
          merchantCountryCode: 'US',
          testEnv: !stripeSdk.getPublishableKey().startsWith('pk_live'),
        },
        applePay: {
          merchantCountryCode: 'US',
        },
        defaultBillingDetails: {},
        returnURL: `${DEEP_LINK_SCHEME}://payment-complete`,
      });

      if (initError) {
        return {
          success: false,
          error: {
            type: 'api_error',
            code: initError.code,
            message: initError.message,
          },
        };
      }

      // Present the payment sheet
      const { error: presentError } = await sdk.presentPaymentSheet();

      if (presentError) {
        // User cancelled is a special case
        if (presentError.code === 'Canceled') {
          return {
            success: false,
            error: {
              type: 'card_error',
              code: 'canceled',
              message: 'Payment was cancelled',
            },
          };
        }

        return {
          success: false,
          error: {
            type: presentError.type || 'card_error',
            code: presentError.stripeErrorCode || presentError.code,
            ...(presentError.declineCode ? { decline_code: presentError.declineCode } : {}),
            ...(presentError.stripeErrorCode ? { sdk_code: presentError.code } : {}),
            message: presentError.message,
          },
        };
      }

      return { success: true };
    } catch (error) {
      logger.error('[StripeService] Error presenting payment sheet:', { error });
      return {
        success: false,
        error: handleStripeError(error) as StripeError,
      };
    }
  }

  /**
   * Charge `amount` through the Stripe Payment Sheet: Apple Pay / Google Pay
   * where the device supports them, the payer's saved cards, and new card
   * entry, in one native sheet. Creates its own PaymentIntent through the
   * same server route and wallet_deposit purpose as the saved-card path, so
   * the deposit is persisted and reconciled exactly the same way.
   *
   * Emits payment_initiated / payment_completed / payment_failed itself.
   * A decline shown *inside* the sheet is recorded on the intent rather than
   * returned to us, so when the sheet ends without success the intent's
   * last_payment_error is read back: a payer who was declined and then
   * closed the sheet is a failure with the real Stripe codes, not a cancel.
   */
  async payWithPaymentSheet(
    amount: number,
    options: { authToken?: string; userId?: string; purpose?: string; flow: PaymentFlow }
  ): Promise<PaymentSheetPayResult> {
    const { flow } = options;
    let intent: StripePaymentIntent;
    try {
      intent = await this.createPaymentIntentSecure(amount, 'usd', options.authToken, {
        userId: options.userId,
        purpose: options.purpose ?? 'wallet_deposit',
        flow,
        includeEphemeralKey: true,
        paymentMethodType: 'payment_sheet',
      });
    } catch (error) {
      // createPaymentIntent has already emitted payment_failed (stage initiate).
      return {
        outcome: 'failed',
        failure: failureEventProps(error, { flow, paymentMethodType: 'payment_sheet' }),
      };
    }

    const sheet = await this.presentPaymentSheet(intent.client_secret, {
      customerId: intent.customerId,
      ephemeralKey: intent.ephemeralKey,
    });

    const completePayment = async (): Promise<PaymentSheetPayResult> => {
      await analyticsService.trackEvent('payment_completed', {
        paymentIntentId: intent.id,
        amount,
        currency: 'usd',
        payment_method_type: 'payment_sheet',
      });
      await analyticsService.incrementUserProperty('payments_completed');
      return { outcome: 'succeeded', paymentIntentId: intent.id };
    };

    if (sheet.success) return completePayment();

    const closedByPayer = sheet.error?.code === 'canceled';
    const retrieved = await this.readLastPaymentFailure(intent.client_secret, intent.id, flow);
    if (retrieved?.status === 'succeeded') return completePayment();

    // A failed SDK response is not proof that Stripe did not capture the
    // payment. Leave anything other than a definite no-charge status pending
    // reconciliation so the caller cannot offer another charge.
    if (
      !retrieved?.status ||
      !['requires_payment_method', 'canceled'].includes(retrieved.status)
    ) {
      logger.warning('[StripeService] Payment Sheet outcome needs reconciliation', {
        paymentIntentId: intent.id,
        status: retrieved?.status,
      });
      return { outcome: 'pending', paymentIntentId: intent.id };
    }

    const recorded = retrieved.failure;
    if (closedByPayer && !recorded) {
      return { outcome: 'cancelled', paymentIntentId: intent.id };
    }

    const failure: FailureEventProps = recorded ?? {
      ...failureEventProps(sheet.error, { flow, paymentMethodType: 'payment_sheet' }),
      payment_intent_id: intent.id,
    };
    await analyticsService.trackEvent('payment_failed', {
      amount,
      currency: 'usd',
      ...failure,
      stage: 'confirm',
      // true: declined inside the sheet, then the payer closed it.
      sheet_closed_after_decline: closedByPayer,
    });
    return { outcome: 'failed', paymentIntentId: intent.id, failure };
  }

  /**
   * Whether the Payment Sheet will offer Google Pay on this device. False on
   * every Android binary built without the plugin's `enableGooglePay` flag
   * (the manifest meta-data it adds is what Google Pay checks), and on iOS.
   */
  async isGooglePayAvailable(): Promise<boolean> {
    if (Platform.OS !== 'android') return false;
    try {
      await stripeSdk.initialize();
      const sdk = stripeSdk.getSDK();
      if (!sdk?.isPlatformPaySupported) return false;
      return !!(await sdk.isPlatformPaySupported({
        googlePay: { testEnv: stripeSdk.getPublishableKeyMode() !== 'live' },
      }));
    } catch {
      return false;
    }
  }

  /** The intent's last_payment_error as failure props, or null when none / unreadable. */
  private async readLastPaymentFailure(
    clientSecret: string,
    paymentIntentId: string,
    method: PaymentMethodTypeTag = 'payment_sheet'
  ): Promise<{
    status?: StripePaymentIntent['status'];
    amount?: number;
    currency?: string;
    failure: FailureEventProps | null;
  } | null> {
    flow: PaymentFlow
  ): Promise<{ status?: StripePaymentIntent['status']; failure: FailureEventProps | null } | null> {
    try {
      const sdk = stripeSdk.getSDK();
      if (!sdk?.retrievePaymentIntent) return null;
      const { paymentIntent } = await sdk.retrievePaymentIntent(clientSecret);
      const rawStatus = paymentIntent?.status;
      const knownStatuses = [
        'RequiresPaymentMethod',
        'RequiresConfirmation',
        'RequiresAction',
        'Processing',
        'RequiresCapture',
        'Canceled',
        'Succeeded',
        'requires_payment_method',
        'requires_confirmation',
        'requires_action',
        'processing',
        'requires_capture',
        'canceled',
        'succeeded',
      ];
      return {
        ...(typeof rawStatus === 'string' && knownStatuses.includes(rawStatus)
          ? { status: mapPaymentIntentStatus(rawStatus) }
          : {}),
        ...(typeof paymentIntent?.amount === 'number' ? { amount: paymentIntent.amount } : {}),
        ...(typeof paymentIntent?.currency === 'string' ? { currency: paymentIntent.currency } : {}),
        failure: failureFromLastPaymentError(
          paymentIntent?.lastPaymentError,
          paymentIntentId,
          method
          'payment_sheet',
          flow
        ),
      };
    } catch (error) {
      logger.warning('[StripeService] Could not reconcile Payment Sheet result', { error });
      return null;
    }
  }

  /**
   * Handle 3D Secure / next actions for a PaymentIntent client secret using the native SDK.
   * Returns the updated PaymentIntent status when available.
   */
  async handleNextAction(clientSecret: string): Promise<StripePaymentIntent> {
    performanceService.startMeasurement('payment_next_action', 'payment_process', {});

    try {
      await stripeSdk.initialize();

      if (!clientSecret) {
        throw {
          type: 'validation_error',
          code: 'invalid_params',
          message: 'clientSecret is required',
        };
      }

      const sdk = stripeSdk.getSDK();
      if (!sdk?.handleNextAction) {
        // Nothing can be authenticated without the SDK; outside development
        // never report a payment that did not happen.
        if (!__DEV__) throw sdkUnavailableError();
        // Fallback: assume succeeded for dev environments
        const fallback: StripePaymentIntent = {
          id: clientSecret.split('_secret_')[0],
          client_secret: clientSecret,
          amount: 0,
          currency: 'usd',
          status: 'succeeded',
        };
        await performanceService.endMeasurement('payment_next_action', {
          success: true,
          status: fallback.status,
        });
        return fallback;
      }

      const { paymentIntent, error } = await sdk.handleNextAction(clientSecret);

      if (error) {
        await performanceService.endMeasurement('payment_next_action', {
          success: false,
          error: String(error),
        });
        throw handleStripeError(error);
      }

      if (paymentIntent) {
        const mapped: StripePaymentIntent = {
          id: paymentIntent.id,
          client_secret: clientSecret,
          amount: paymentIntent.amount ?? 0,
          currency: paymentIntent.currency ?? 'usd',
          status: mapPaymentIntentStatus(paymentIntent.status),
        };
        await performanceService.endMeasurement('payment_next_action', {
          success: true,
          status: mapped.status,
        });
        return mapped;
      }

      // No intent returned
      await performanceService.endMeasurement('payment_next_action', { success: false });
      throw { type: 'api_error', message: 'No payment intent returned from handleNextAction' };
    } catch (error) {
      logger.error('[StripeService] Error handling next action:', { error });
      await performanceService.endMeasurement('payment_next_action', {
        success: false,
        error: String(error),
      });
      throw handleStripeError(error);
    }
  }

  // ── Secure idempotent wrappers ───────────────────────────────────────────

  /**
   * Create a payment intent with idempotency and duplicate protection.
   * This is the secure way to create payments.
   */
  async createPaymentIntentSecure(
    amount: number,
    currency: string = 'usd',
    authToken: string | undefined,
    options: {
      /** Which money flow this charge pays for; payment_failed's `flow`. */
      flow: PaymentFlow;
      userId?: string;
      purpose?: string;
      metadata?: Record<string, string>;
      includeEphemeralKey?: boolean;
      paymentMethodType?: PaymentMethodTypeTag;
    }
  ): Promise<StripePaymentIntent> {
    const { userId = 'anonymous', purpose = 'payment' } = options;

    // Deterministic key: only used for the client-side rapid-double-click
    // guard below (checkDuplicatePayment/recordPaymentAttempt), NOT sent to
    // Stripe — it collides for 24h across any repeat of the same
    // user+amount+purpose, which would incorrectly block a legitimate second
    // deposit of the same amount if used as the actual Stripe idempotency key.
    const dedupeKey = generateIdempotencyKey(userId, amount, purpose);

    // Check for duplicate submission
    if (checkDuplicatePayment(dedupeKey)) {
      const duplicateError = {
        type: 'idempotency_error',
        code: 'duplicate_transaction',
        message: 'This payment is already being processed. Please wait.',
      };
      throw duplicateError;
    }

    // Record the payment attempt
    recordPaymentAttempt(dedupeKey);

    // Separate, per-attempt key actually sent to Stripe via the backend —
    // stable across this call's own automatic retries, distinct per attempt.
    const stripeIdempotencyKey = generateStripeIdempotencyKey(userId, purpose);

    try {
      // Use retry wrapper for transient errors
      const result = await withPaymentRetry(
        async () => {
          return await this.createPaymentIntent(amount, currency, authToken, stripeIdempotencyKey, {
            flow: options.flow,
            includeEphemeralKey: options.includeEphemeralKey,
            paymentMethodType: options.paymentMethodType,
          });
        },
        {
          maxRetries: 3,
          baseDelayMs: 1000,
          maxDelayMs: 5000,
        }
      );

      // Payment successful, complete the attempt tracking
      completePaymentAttempt(dedupeKey);

      return result;
    } catch (error) {
      // Parse and log the error
      const paymentError = parsePaymentError(error);
      await logPaymentError(paymentError, {
        amount,
        currency,
        userId,
        stage: 'initiate',
      });

      // Complete the attempt tracking (allows retry after error)
      completePaymentAttempt(dedupeKey);

      throw error;
    }
  }

  /**
   * Confirm payment with enhanced error handling and logging.
   */
  async confirmPaymentSecure(
    paymentIntentClientSecret: string,
    paymentMethodId: string,
    authToken: string | undefined,
    options: {
      /** Which money flow this charge pays for; payment_failed's `flow`. */
      flow: PaymentFlow;
      userId?: string;
      /** The saved card's details, so a re-added copy of a blocked card is caught too. */
      paymentMethod?: BlockablePaymentMethod;
    }
  ): Promise<StripePaymentIntent> {
    const { userId, flow } = options;
    const card: BlockablePaymentMethod = options.paymentMethod?.id === paymentMethodId
      ? options.paymentMethod
      : { id: paymentMethodId };

    // A card declined as fraudulent earlier this session is declined again on
    // every retry; stop here instead of asking Stripe.
    const blockedEntry = findBlockedPaymentMethod(card);
    if (blockedEntry) {
      const failure = await trackRetryBlocked(blockedEntry, { stage: 'confirm', paymentMethodId, flow });
      throw Object.assign(new Error(BLOCKED_CARD_MESSAGE), {
        type: failure.type ?? 'card_error',
        code: failure.code ?? 'card_declined',
        decline_code: failure.decline_code,
        retry_blocked: true,
      });
    }

    try {
      // Confirmed once, never retried: a confirm whose response was lost may
      // already have charged the card, and a second confirm cannot tell.
      // confirmPayment reads the intent back instead.
      const result = await this.confirmPayment(paymentIntentClientSecret, paymentMethodId, authToken);
      const result = await withPaymentRetry(
        async () => {
          return await this.confirmPayment(paymentIntentClientSecret, paymentMethodId, authToken, flow);
        },
        {
          maxRetries: 2, // Fewer retries for confirmation
          baseDelayMs: 2000,
          maxDelayMs: 5000,
        }
      );

      return result;
    } catch (error) {
      // Parse and log the error
      const paymentError = parsePaymentError(error);
      await logPaymentError(paymentError, {
        paymentIntentId: getPaymentIntentIdFromClientSecret(paymentIntentClientSecret),
        userId,
        stage: 'confirm',
      });

      const failure = failureEventProps(error, { flow, paymentMethodType: 'card' });
      if (isBlockingDecline(failure)) blockPaymentMethod(card, failure);

      throw error;
    }
  }

  // ── Apple Pay ────────────────────────────────────────────────────────────

  /**
   * Check if Apple Pay is supported on this device.
   */
  async isApplePaySupported(): Promise<boolean> {
    try {
      // Apple Pay is only available on iOS
      if (Platform.OS !== 'ios') {
        return false;
      }

      await stripeSdk.initialize();

      // Check if the SDK is available and has Apple Pay support
      const sdk = stripeSdk.getSDK();
      if (!sdk) {
        return false;
      }

      // Try to access isApplePaySupported from the SDK
      // The method might be at different locations depending on SDK version
      const isApplePaySupportedFn =
        sdk.isApplePaySupported || sdk.ApplePay?.isApplePaySupported;

      if (typeof isApplePaySupportedFn === 'function') {
        return await isApplePaySupportedFn();
      }

      return false;
    } catch (error) {
      logger.error('[StripeService] Error checking Apple Pay support:', { error });
      return false;
    }
  }

  /**
   * Present Apple Pay payment sheet.
   */
  async presentApplePay(
    amount: number,
    description: string = 'Add Money to Wallet',
    cartItems?: { label: string; amount: string; type?: 'final' | 'pending' }[]
  ): Promise<{
    success: boolean;
    error?: string;
    errorCode?: string;
  }> {
    try {
      // Check platform first - Apple Pay is iOS only
      if (Platform.OS !== 'ios') {
        return {
          success: false,
          error: 'Apple Pay is only available on iOS',
          errorCode: 'platform_not_supported',
        };
      }

      // Validate amount - enforce Stripe's minimum charge amount
      if (amount < 0.5) {
        return {
          success: false,
          error: 'Amount must be at least $0.50',
          errorCode: 'invalid_amount',
        };
      }

      // If custom cartItems are provided, validate that their total matches the amount
      if (cartItems && cartItems.length > 0) {
        const totalFromCart = cartItems.reduce((sum, item) => {
          const itemAmount = Number(item.amount);
          return Number.isFinite(itemAmount) ? sum + itemAmount : sum;
        }, 0);

        const totalFromCartInCents = Math.round(totalFromCart * 100);
        const amountInCents = Math.round(amount * 100);

        if (
          Number.isFinite(totalFromCartInCents) &&
          Number.isFinite(amountInCents) &&
          totalFromCartInCents !== amountInCents
        ) {
          logger.warning('[StripeService] Apple Pay amount mismatch:', { amount, totalFromCart });
          return {
            success: false,
            error: 'Payment amount does not match cart total',
            errorCode: 'amount_mismatch',
          };
        }
      }

      await stripeSdk.initialize();

      const sdk = stripeSdk.getSDK();
      if (!sdk) {
        return {
          success: false,
          error: 'Stripe SDK not available',
          errorCode: 'sdk_unavailable',
        };
      }

      // Get the presentApplePay function from SDK
      const presentApplePayFn =
        sdk.presentApplePay || sdk.ApplePay?.presentApplePay;

      if (typeof presentApplePayFn !== 'function') {
        return {
          success: false,
          error: 'Apple Pay not available in this SDK version',
          errorCode: 'apple_pay_unavailable',
        };
      }

      // Prepare cart items
      const items = cartItems || [
        {
          label: description,
          amount: amount.toFixed(2),
          type: 'final' as const,
        },
      ];

      // Present the Apple Pay sheet
      const { error: presentError } = await presentApplePayFn({
        cartItems: items,
        country: 'US',
        currency: 'USD',
        requiredShippingAddressFields: [],
        requiredBillingContactFields: ['postalAddress'],
      });

      if (presentError) {
        logger.error('[StripeService] Apple Pay presentation error:', { error: presentError });

        // Handle user cancellation separately
        const cancelCodes = ['Canceled', 'canceled', 'USER_CANCELLED', 'user_cancelled'];
        if (presentError.code && cancelCodes.includes(presentError.code)) {
          return {
            success: false,
            error: 'Payment cancelled by user',
            errorCode: 'cancelled',
          };
        }

        return {
          success: false,
          error: presentError.message || 'Failed to present Apple Pay',
          errorCode: presentError.code,
        };
      }

      // If we get here, the payment was presented successfully
      // Note: The actual payment confirmation should be handled separately
      // using confirmApplePayPayment with the client secret
      return {
        success: true,
      };
    } catch (error) {
      logger.error('[StripeService] Error presenting Apple Pay:', { error });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        errorCode: 'unknown_error',
      };
    }
  }

  // ── Small utilities ──────────────────────────────────────────────────────

  /** Format card brand + last-4 for display. */
  formatCardDisplay(paymentMethod: StripePaymentMethod): string {
    const brand = paymentMethod.card.brand.toUpperCase();
    const last4 = paymentMethod.card.last4;
    return `${brand} •••• •••• •••• ${last4}`;
  }

  /** Basic Luhn-algorithm card number validation. */
  validateCardNumber(cardNumber: string): boolean {
    return validateCardNumberFn(cardNumber);
  }

  /**
   * Parse a Stripe error to detect mode mismatch issues.
   * @returns User-friendly error message if mode mismatch is detected, otherwise original message
   */
  parseStripeError(error: any): string {
    if (!error) return 'An unknown error occurred';

    // Plain objects (edge-function JSON bodies such as { error: { message } }
    // or { code }) have no `message`, and Object#toString() gives
    // "[object Object]" — which was shown verbatim in the add-card and
    // payment-element error banners. Look inside the common nested shapes
    // and never surface the bare object tag.
    const nested = [error.message, error.error?.message, error.error, error.localizedMessage].find(
      (m: unknown): m is string => typeof m === 'string' && m.trim().length > 0
    );
    const stringified = nested ?? String(error);
    const errorMessage =
      stringified === '[object Object]'
        ? 'Something went wrong with the payment. Please try again.'
        : stringified;

    // Handle network and timeout errors with user-friendly messages
    // Distinguish our own infra timeouts (TIMEOUT code) from a browser/OS-level
    // TimeoutError so we don't blame the user's connection when the real cause
    // is an Edge Function that isn't deployed or a paused Supabase project.
    if (
      (error as any)?.code === 'TIMEOUT' ||
      ((error as any)?.type === 'network_error' && errorMessage.includes('timed out'))
    ) {
      return 'Payment service is temporarily unavailable. Please try again later.';
    }

    if (
      error.name === 'TimeoutError' ||
      errorMessage.includes('timed out') ||
      errorMessage.includes('timeout')
    ) {
      return 'Connection timed out. Please check your internet connection and try again.';
    }

    if (error.name === 'AbortError') {
      // Don't show the generic "Aborted" message
      return 'Connection interrupted. Please check your internet connection and try again.';
    }

    if (
      error.name === 'NetworkError' ||
      errorMessage.includes('Network') ||
      errorMessage.includes('fetch failed')
    ) {
      return 'Unable to connect. Please check your internet connection.';
    }

    // Detect test/live mode mismatch
    if (
      errorMessage.includes('No such setupintent') ||
      errorMessage.includes('No such paymentintent')
    ) {
      if (errorMessage.includes('live mode') && errorMessage.includes('test mode key')) {
        return 'Payment configuration error: Your payment keys are in different modes. Please contact support or check your environment configuration.';
      }
      if (errorMessage.includes('test mode') && errorMessage.includes('live mode key')) {
        return 'Payment configuration error: Your payment keys are in different modes. Please contact support or check your environment configuration.';
      }
    }

    // Return original message if no special case detected
    return errorMessage;
  }
}

/** Legacy singleton. Prefer the focused sub-services in new code. */
export const stripeService = new StripeService();
