/**
 * Fetch utility with timeout and retry support
 * 
 * Provides configurable timeout and exponential backoff retry logic
 * for network requests to handle poor connectivity gracefully.
 */

import { API_TIMEOUTS } from '../config/network';

export interface FetchWithTimeoutOptions extends RequestInit {
  timeout?: number;
  retries?: number;
  retryDelay?: number;
  retryOn?: (response: Response | null, error: Error | null) => boolean;
}

export interface RetryConfig {
  maxRetries: number;
  baseDelay: number;
  maxDelay: number;
  backoffMultiplier: number;
}

const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelay: 1000, // 1 second
  maxDelay: 10000, // 10 seconds max
  backoffMultiplier: 2,
};

/**
 * Calculate exponential backoff delay with jitter
 */
function calculateBackoff(attempt: number, config: RetryConfig): number {
  const exponentialDelay = config.baseDelay * Math.pow(config.backoffMultiplier, attempt);
  const delay = Math.min(exponentialDelay, config.maxDelay);
  // Add jitter (±25% random variation) - simplified calculation
  const jitter = delay * (Math.random() - 0.5) * 0.5;
  return Math.max(0, delay + jitter);
}

/**
 * True for failures caused by the device's connection rather than the app.
 * Only thrown fetch failures reach the reporting paths below — an HTTP error
 * status resolves as a Response — so these are almost always a dropped or
 * stalled connection (e.g. cellular going dead mid-startup).
 */
function isConnectivityError(error: any): boolean {
  if (!error) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError' || error.name === 'NetworkError') {
    return true;
  }
  const message = String(error.message ?? '').toLowerCase();
  return (
    message.includes('timed out') ||
    message.includes('timeout') ||
    message.includes('network') ||
    message.includes('failed to fetch') ||
    message.includes('load failed') ||
    message.includes('connection')
  );
}

/**
 * Fetch rejections are usually Errors, but anything can be thrown. Wrap
 * non-Errors so the report has a readable message and keeps the original.
 */
function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  const wrapped: Error & { cause?: unknown } = new Error(
    typeof value === 'string' ? value : `Non-Error thrown: ${String(value)}`
  );
  wrapped.cause = value;
  return wrapped;
}

/**
 * Connectivity failures are recorded as a breadcrumb, not an exception: as
 * exceptions every dead cellular connection became a Sentry issue that no code
 * change could fix. The breadcrumb still gives context to any real error that
 * follows. Anything else (e.g. a malformed URL) is still captured.
 *
 * Cancellation by the caller's own signal (navigation, unmount, app
 * backgrounding) says nothing about the network, so it gets its own breadcrumb
 * category instead of being counted as connectivity.
 */
function reportFetchFailure(
  value: unknown,
  url: string,
  opts?: { abortedByExternalSignal?: boolean }
): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const Sentry = require('@sentry/react-native');
    if (!Sentry) return;
    const error = toError(value);
    const external = opts?.abortedByExternalSignal === true;
    if (external || isConnectivityError(error)) {
      if (typeof Sentry.addBreadcrumb === 'function') {
        Sentry.addBreadcrumb({
          category: external ? 'http.abort.external' : 'http.connectivity',
          level: external ? 'info' : 'warning',
          message: `${error.name}: ${error.message}`,
          // Redact query params to avoid leaking sensitive data
          data: { url: url.split('?')[0] },
        });
      }
      return;
    }
    if (typeof Sentry.captureException === 'function') {
      Sentry.captureException(error);
    }
  } catch {
    // ignore when Sentry is not available
  }
}

/**
 * Default retry logic: retry on network errors and 5xx server errors
 */
function shouldRetryDefault(response: Response | null, error: Error | null): boolean {
  // Retry on network errors (no response)
  if (error) {
    // Never retry our own timeout. The attempt already spent the caller's whole
    // budget on a stalled connection, so retrying multiplies the wait (retries: 2
    // turns a 15s failure into ~45s of spinner) for little gain. The caller's
    // next refresh trigger (focus, foreground, pull-to-refresh) is the retry.
    // This was already the de facto behavior: the TimeoutError message says
    // "timed out", which the 'timeout' check below never matched.
    if (error.name === 'TimeoutError') {
      return false;
    }

    // Normalize message for case-insensitive matching (catches "Network request failed", etc.)
    const message = error.message.toLowerCase();
    
    // Retry on timeout, network, and abort errors
    if (error.name === 'AbortError' || 
        message.includes('timeout') ||
        message.includes('network') ||
        message.includes('fetch')) {
      return true;
    }
  }
  
  // Retry on 5xx server errors and 429 (rate limit)
  if (response && (response.status >= 500 || response.status === 429)) {
    return true;
  }
  
  return false;
}

/**
 * Fetch with configurable timeout and automatic retries
 * 
 * @param url - URL to fetch
 * @param options - Fetch options with timeout and retry configuration
 * @returns Promise resolving to Response
 * @throws Error if all retries fail or timeout occurs
 * 
 * Note: retries parameter is the number of ADDITIONAL attempts after the initial request.
 * For example, retries: 2 means 3 total attempts (1 initial + 2 retries).
 * 
 * If options.signal is provided, the request can be cancelled externally in addition
 * to the internal timeout. Both signals will trigger cancellation.
 */
export async function fetchWithTimeout(
  url: string,
  options: FetchWithTimeoutOptions = {}
): Promise<Response> {
  // A write is never resent unless the caller says how often: a timed-out
  // POST may already have run on the server, and resending it can create a
  // second bounty, message or charge. Callers whose server dedupes the write
  // (an idempotency key, a unique constraint) pass `retries` themselves.
  const method = String(options.method ?? 'GET').toUpperCase();
  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const {
    timeout = API_TIMEOUTS.DEFAULT,
    retries = isWrite ? 0 : DEFAULT_RETRY_CONFIG.maxRetries,
    retryDelay = DEFAULT_RETRY_CONFIG.baseDelay,
    retryOn = shouldRetryDefault,
    signal: externalSignal,
    ...fetchOptions
  } = options;

  const retryConfig: RetryConfig = {
    ...DEFAULT_RETRY_CONFIG,
    maxRetries: retries,
    baseDelay: retryDelay,
  };

  let lastError: Error | null = null;

  // Total attempts = initial + retries (e.g., retries: 2 means 3 total attempts)
  const totalAttempts = retryConfig.maxRetries + 1;

  // Support external cancellation across retries by keeping a reference
  // to the currently-active internal controller. When the external signal
  // aborts we forward the abort to the current controller so subsequent
  // attempts are also cancelled.
  let currentController: AbortController | null = null;
  let abortedByExternalSignal = false;
  if (externalSignal) {
    if (externalSignal.aborted) {
      abortedByExternalSignal = true;
    } else {
      externalSignal.addEventListener('abort', () => {
        abortedByExternalSignal = true;
        currentController?.abort();
      }, { once: true });
    }
  }

  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    // Create abort controller for timeout
    const controller = new AbortController();
    currentController = controller;
    
    try {
      const timeoutId = setTimeout(() => {
        controller.abort();
      }, timeout);

      try {
        const response = await fetch(url, {
          ...fetchOptions,
          signal: controller.signal,
        });

        clearTimeout(timeoutId);
        lastError = null;

        // If the external signal aborted while we were waiting, short-circuit
        // and treat this as an external cancellation (no retries).
        if (abortedByExternalSignal) {
          const cancelError: Error & { cause?: unknown } = new Error('Connection interrupted. Please try again.');
          cancelError.name = 'AbortError';
          throw cancelError;
        }

        // Check if we should retry based on response
        const isLastAttempt = attempt === totalAttempts - 1;
        if (!isLastAttempt && retryOn(response, null)) {
          const delay = calculateBackoff(attempt, retryConfig);
          // Only log retry attempts in development to avoid noise and potential URL leakage
          if (__DEV__) {
            // Redact query params to avoid leaking sensitive data
            const redactedUrl = url.split('?')[0];
            console.log(`[fetchWithTimeout] Retrying request to ${redactedUrl} after ${delay}ms (attempt ${attempt + 1}/${totalAttempts - 1} retries)`);
          }
          await new Promise(resolve => setTimeout(resolve, delay));
          currentController = null;
          continue;
        }

        return response;
      } catch (error) {
        clearTimeout(timeoutId);
        throw error;
      }
    } catch (error: any) {
      lastError = error;

      // Convert AbortError to appropriate error type based on cause
      if (error.name === 'AbortError') {
        if (abortedByExternalSignal) {
          // External cancellation - preserve as AbortError with clear message
          const cancelError: Error & { cause?: unknown } = new Error('Connection interrupted. Please try again.');
          cancelError.name = 'AbortError';
          cancelError.cause = error;
          lastError = cancelError;
        } else {
          // Internal timeout - convert to TimeoutError with clear message
          const timeoutError: Error & { cause?: unknown } = new Error(
            `Connection timed out after ${Math.round(timeout / 1000)} seconds. Please check your internet connection and try again.`
          );
          timeoutError.name = 'TimeoutError';
          timeoutError.cause = error;
          lastError = timeoutError;
        }
      }

      // Check if we should retry based on error
      const isLastAttempt = attempt === totalAttempts - 1;

      // If cancellation was triggered externally, do not retry — short-circuit
      if (abortedByExternalSignal) {
        reportFetchFailure(lastError, url, { abortedByExternalSignal: true });
        throw lastError;
      }
      if (!isLastAttempt && retryOn(null, lastError)) {
        const delay = calculateBackoff(attempt, retryConfig);
        // Only log retry attempts in development
        if (__DEV__) {
          const redactedUrl = url.split('?')[0];
          console.log(`[fetchWithTimeout] Retrying request to ${redactedUrl} after ${delay}ms due to error: ${lastError?.message} (attempt ${attempt + 1}/${totalAttempts - 1} retries)`);
        }
        await new Promise(resolve => setTimeout(resolve, delay));
        currentController = null;
        continue;
      }

      // No more retries, report and throw the error
      reportFetchFailure(lastError, url);
      throw lastError;
    }
  }

  // Should not reach here, but handle edge case — report if available
  const fallbackError =
    lastError ||
    new Error(
      `Request to ${url} failed after ${totalAttempts} attempts. ` +
        `Retry configuration: maxRetries=${retryConfig.maxRetries}, ` +
        `baseDelay=${retryConfig.baseDelay}ms, maxDelay=${retryConfig.maxDelay}ms, ` +
        `backoffMultiplier=${retryConfig.backoffMultiplier}.` +
        (abortedByExternalSignal ? ' Request was aborted by an external signal.' : '')
    );
  reportFetchFailure(fallbackError, url, { abortedByExternalSignal });
  throw fallbackError;
}

/**
 * Fetch with timeout (no retries)
 * Useful when you want timeout protection but not retry logic
 */
export async function fetchWithTimeoutOnly(
  url: string,
  options: RequestInit & { timeout?: number } = {}
): Promise<Response> {
  const { timeout = API_TIMEOUTS.DEFAULT, ...fetchOptions } = options;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, timeout);

  try {
    const response = await fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error: any) {
    clearTimeout(timeoutId);

    reportFetchFailure(error, url);

    // Convert AbortError to timeout error for clarity
    if (error.name === 'AbortError') {
      const timeoutError = new Error(`Network request timed out after ${timeout}ms`);
      timeoutError.name = 'TimeoutError';
      throw timeoutError;
    }

    throw error;
  }
}
