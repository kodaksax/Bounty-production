/**
 * Initiates a Connect-native payout — money already held in the user's Stripe
 * Connect account going out to their bank account or debit card.
 *
 * This never debits a local ledger and never asks the server to move platform
 * funds first; the balance is already in the connected account. See
 * docs/payments/CONNECT_NATIVE_PAYOUT_ARCHITECTURE.md.
 *
 * Amounts are in cents throughout, matching Stripe and useConnectBalance.
 */
import { useCallback, useRef, useState } from 'react';
import { config } from '../lib/config';
import { API_BASE_URL } from '../lib/config/api';
import { analyticsService } from '../lib/services/analytics-service';
import { logger } from '../lib/utils/error-logger';
import { classifyPayoutFailure } from '../lib/utils/payout-analytics';
import { useAuthContext } from './use-auth-context';

export type PayoutMethod = 'instant' | 'standard';

export type PayoutPhase = 'idle' | 'processing' | 'completed' | 'failed';

export interface PayoutResult {
  payoutId: string | null;
  payoutMethod: PayoutMethod;
  /** Stripe's own payout status: pending | in_transit | paid | failed | canceled. */
  status: string;
  amountCents: number;
  currency: string;
  /** Stripe's estimated arrival, epoch seconds. Null when Stripe did not supply one. */
  arrivalDate: number | null;
  remainingAvailableCents: number | null;
  duplicate: boolean;
  message: string;
  requestId?: string;
}

export interface PayoutError {
  code: string;
  message: string;
  /** True when retrying the same request could plausibly succeed. */
  retryable: boolean;
  requestId?: string;
}

export interface UseConnectPayoutResult {
  phase: PayoutPhase;
  result: PayoutResult | null;
  error: PayoutError | null;
  isProcessing: boolean;
  withdraw: (input: {
    amountCents: number;
    method: PayoutMethod;
    destinationId?: string;
  }) => Promise<PayoutResult | null>;
  reset: () => void;
}

/**
 * Failures where the request itself is the problem — retrying it unchanged
 * would fail identically, so the UI offers "fix and try again" rather than a
 * bare Retry.
 */
const NON_RETRYABLE_CODES = new Set([
  'no_connect_account',
  'connect_not_onboarded',
  'payouts_disabled',
  'no_available_funds',
  'insufficient_balance',
  'instant_unsupported',
  'no_debit_card',
  'debit_card_not_found',
  'account_suspended',
  'account_banned',
  'instant_limit_exceeded',
  'native_payouts_disabled',
  // One withdrawal in flight at a time. Retrying the identical request now
  // fails identically; it becomes valid on its own once the in-flight payout
  // settles (1-2 business days), so this is not a bare-Retry situation.
  'withdrawal_already_in_progress',
  // Server-side attempt limit / failed-attempt lockout; the response says how
  // long to wait. See supabase/functions/_shared/withdrawal-guard.ts.
  'withdrawal_rate_limited',
]);

/**
 * Payout statuses that mean the money will not arrive: the payout was created
 * but the bank/card rejected it ('failed'), or it was reversed before sending
 * ('canceled'). A 200 carrying one of these is NOT a success — rendering it as
 * the green "Withdrawal sent" card is the false-success half of the
 * contradictory-messaging bug. pending / in_transit / paid all mean the money
 * is on its way or already there.
 *
 * Both the Stripe spelling ('canceled') and the ledger spelling ('cancelled')
 * are covered: a fresh payout carries Stripe's status, but the idempotent
 * replay of an already-submitted withdrawal returns the ledger status instead.
 */
const FAILED_PAYOUT_STATUSES = new Set(['failed', 'canceled', 'cancelled']);

/**
 * Idempotency key for a single withdrawal attempt. Generated client-side and
 * held across retries of that attempt so a network timeout followed by a retry
 * cannot produce two payouts — the server replays the first result instead.
 */
function newIdempotencyKey(): string {
  const random = Math.random().toString(36).slice(2);
  return `payout_${Date.now()}_${random}`;
}

/** A payout request that stalls ends here instead of showing "processing" forever. */
const PAYOUT_REQUEST_TIMEOUT_MS = 30_000;

export function useConnectPayout(): UseConnectPayoutResult {
  const { session } = useAuthContext();
  const [phase, setPhase] = useState<PayoutPhase>('idle');
  const [result, setResult] = useState<PayoutResult | null>(null);
  const [error, setError] = useState<PayoutError | null>(null);

  // Held per attempt, not per request, so a retry of the same withdrawal
  // reuses the key and the server can recognise it as a replay.
  const idempotencyKeyRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);

  const reset = useCallback(() => {
    idempotencyKeyRef.current = null;
    setPhase('idle');
    setResult(null);
    setError(null);
  }, []);

  const withdraw = useCallback(
    async (input: { amountCents: number; method: PayoutMethod; destinationId?: string }) => {
      const token = session?.access_token;
      if (!token) {
        setError({ code: 'not_authenticated', message: 'Please sign in again.', retryable: false });
        setPhase('failed');
        return null;
      }

      // Double-submit guard: a second tap while the first is in flight must
      // never start a second payout.
      if (inFlightRef.current) return null;
      inFlightRef.current = true;

      if (!idempotencyKeyRef.current) {
        idempotencyKeyRef.current = newIdempotencyKey();
      }

      setPhase('processing');
      setError(null);

      const endpoint = input.method === 'instant' ? '/connect/instant-payout' : '/connect/payout';

      // Mirrors withdraw-with-bank-screen.tsx's legacy-path tracking so both
      // withdrawal routes report through the same funnel. Fire-and-forget —
      // analytics must never add latency to the payout request itself, and
      // must not extend how long inFlightRef blocks a second submission.
      void analyticsService
        .trackEvent('payout_initiated', {
          amount: input.amountCents / 100,
          currency: 'usd',
          method: input.method === 'instant' ? 'stripe_connect_instant' : 'stripe_connect_native',
        })
        .catch(() => {
          /* analytics is best-effort */
        });

      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), PAYOUT_REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(`${API_BASE_URL}${endpoint}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            ...(config.supabase.anonKey ? { apikey: config.supabase.anonKey } : {}),
          },
          body: JSON.stringify({
            // The server derives the Connect account from the JWT. Deliberately
            // no account id here — the client cannot name one.
            amount: input.amountCents / 100,
            idempotencyKey: idempotencyKeyRef.current,
            ...(input.destinationId ? { destinationId: input.destinationId } : {}),
          }),
          signal: abort.signal,
        });

        const data = await response.json().catch(() => ({}));
        const requestId =
          typeof data?.requestId === 'string'
            ? data.requestId
            : (response.headers?.get?.('x-request-id') ?? undefined);

        if (!response.ok) {
          // rawCode is what actually came back from the server — kept as
          // undefined rather than defaulted, because classifyPayoutFailure()
          // treats any truthy code (with stripeAttempted !== true) as a
          // business-rule rejection. Defaulting a missing/malformed code to
          // the string 'payout_failed' before classifying would make that
          // string look like a real business-rule code and misclassify a
          // genuinely unknown failure as payout_rejected. `code` below is the
          // separate UI-facing fallback used for PayoutError.code display and
          // the NON_RETRYABLE_CODES lookup, which has always needed a
          // non-empty string.
          const rawCode = typeof data?.code === 'string' ? data.code : undefined;
          const code = rawCode ?? 'payout_failed';
          const stripeAttempted = data?.stripeAttempted === true;
          const payoutError: PayoutError = {
            code,
            // The server's sentence only when it is one of its coded, written
            // answers; anything else (a proxy page, a raw provider error) gets
            // plain copy.
            message:
              rawCode && typeof data?.error === 'string'
                ? data.error
                : 'We could not complete your withdrawal. Please try again.',
            retryable: !NON_RETRYABLE_CODES.has(code),
            requestId,
          };
          // A non-retryable failure means this attempt is closed; drop the key
          // so a corrected attempt is treated as genuinely new.
          if (!payoutError.retryable) idempotencyKeyRef.current = null;
          const eventName = classifyPayoutFailure({ code: rawCode, stripeAttempted });
          void analyticsService
            .trackEvent(eventName, {
              amount: input.amountCents / 100,
              currency: 'usd',
              method:
                input.method === 'instant' ? 'stripe_connect_instant' : 'stripe_connect_native',
              code,
              stripeAttempted,
              requestId,
              ...(typeof data?.pendingAmount === 'number'
                ? { pendingAmount: data.pendingAmount }
                : {}),
              reason: payoutError.message.slice(0, 200),
            })
            .catch(() => {
              /* analytics is best-effort */
            });
          setError(payoutError);
          setPhase('failed');
          return null;
        }

        if (typeof data?.payoutId !== 'string' || !data.payoutId) {
          const responseStatus = typeof data?.status === 'string' ? data.status : 'missing';
          logger.critical('Malformed payout success response', {
            operation: 'connect_native_payout',
            code: 'malformed_payout_success_response',
            payoutMethod: input.method,
            responseStatus,
            hasPayoutId: typeof data?.payoutId === 'string' && !!data.payoutId,
            duplicate: data?.duplicate === true,
            requestId,
          });
          void analyticsService
            .trackEvent('payout_failed', {
              amount: input.amountCents / 100,
              currency: 'usd',
              method:
                input.method === 'instant' ? 'stripe_connect_instant' : 'stripe_connect_native',
              code: 'malformed_payout_success_response',
              reason: 'server_returned_success_without_payout_id',
              responseStatus,
              requestId,
            })
            .catch(() => {
              /* analytics is best-effort */
            });
          setError({
            code: 'unknown_payout_state',
            message:
              'Your withdrawal status is being verified. Do not submit it again — retrying will safely check the same request.',
            retryable: true,
            requestId,
          });
          setPhase('failed');
          return null;
        }

        const payoutResult: PayoutResult = {
          payoutId: data.payoutId,
          payoutMethod: data.payoutMethod === 'instant' ? 'instant' : 'standard',
          status: typeof data.status === 'string' ? data.status : 'pending',
          amountCents:
            typeof data.amount === 'number' ? Math.round(data.amount * 100) : input.amountCents,
          currency: typeof data.currency === 'string' ? data.currency : 'usd',
          arrivalDate: typeof data.arrivalDate === 'number' ? data.arrivalDate : null,
          remainingAvailableCents:
            typeof data.remainingAvailableCents === 'number' ? data.remainingAvailableCents : null,
          duplicate: data.duplicate === true,
          message: typeof data.message === 'string' ? data.message : 'Withdrawal sent.',
          requestId,
        };

        // Honor Stripe's own status before declaring success. A payout the
        // provider created as failed or canceled must not surface as the green
        // success card.
        if (FAILED_PAYOUT_STATUSES.has(payoutResult.status)) {
          // A brand-new payout can be returned here as failed/canceled before
          // the webhook settles the local row; keep the key pinned so Retry
          // safely replays this attempt rather than creating a second payout.
          //
          // Once the row is terminal and we're seeing an idempotent replay of
          // that terminal state, allow the next tap to start a genuinely new
          // attempt by rotating the key.
          if (payoutResult.duplicate) {
            idempotencyKeyRef.current = null;
          }
          // A duplicate is the server replaying a payout it already recorded,
          // not a new Stripe outcome: payout_rejected, not a second failure.
          void analyticsService
            .trackEvent(
              classifyPayoutFailure({
                code: 'payout_declined',
                stripeAttempted: true,
                duplicate: payoutResult.duplicate,
              }),
              {
              amount: payoutResult.amountCents / 100,
              currency: payoutResult.currency,
              method:
                input.method === 'instant' ? 'stripe_connect_instant' : 'stripe_connect_native',
              code: 'payout_declined',
              duplicate: payoutResult.duplicate,
              reason: `stripe_status_${payoutResult.status}`,
              payoutId: payoutResult.payoutId ?? undefined,
              requestId,
              }
            )
            .catch(() => {
              /* analytics is best-effort */
            });
          setError({
            code: payoutResult.duplicate ? 'payout_declined' : 'unknown_payout_state',
            message: payoutResult.duplicate
              ? 'This withdrawal did not go through. Check your payout details and try again.'
              : 'Your withdrawal status is still being finalized. Do not submit it again — retrying will safely check the same request.',
            retryable: true,
            requestId,
          });
          setPhase('failed');
          return null;
        }

        idempotencyKeyRef.current = null;
        void analyticsService
          .trackEvent('payout_success', {
            amount: payoutResult.amountCents / 100,
            currency: payoutResult.currency,
            method: input.method === 'instant' ? 'stripe_connect_instant' : 'stripe_connect_native',
            payoutId: payoutResult.payoutId ?? undefined,
            requestId,
          })
          .catch(() => {
            /* analytics is best-effort */
          });
        setResult(payoutResult);
        setPhase('completed');
        return payoutResult;
      } catch (networkError) {
        console.error('[use-connect-payout] withdrawal request failed:', networkError);
        const timedOut = (networkError as { name?: string } | null)?.name === 'AbortError';
        // The request may or may not have reached Stripe, so whether a
        // payout was actually attempted is genuinely unknown — this stays
        // payout_failed rather than being downgraded to a rejection.
        void analyticsService
          .trackEvent('payout_failed', {
            amount: input.amountCents / 100,
            currency: 'usd',
            method: input.method === 'instant' ? 'stripe_connect_instant' : 'stripe_connect_native',
            code: timedOut ? 'timeout' : 'network_error',
            reason: timedOut ? 'timeout' : 'network_error',
          })
          .catch(() => {
            /* analytics is best-effort */
          });
        // The idempotency key is deliberately RETAINED so a retry replays
        // rather than double-pays.
        setError(
          timedOut
            ? {
                // Sent, but no answer: shown as "Verifying", not as a failure.
                code: 'unknown_payout_state',
                message:
                  'Your withdrawal status is being verified. Do not submit it again — retrying will safely check the same request.',
                retryable: true,
              }
            : {
                code: 'network_error',
                message:
                  'We could not reach the server. If your withdrawal already went through, retrying is safe — it will not send twice.',
                retryable: true,
              }
        );
        setPhase('failed');
        return null;
      } finally {
        clearTimeout(timer);
        inFlightRef.current = false;
      }
    },
    [session?.access_token]
  );

  return {
    phase,
    result,
    error,
    isProcessing: phase === 'processing',
    withdraw,
    reset,
  };
}
