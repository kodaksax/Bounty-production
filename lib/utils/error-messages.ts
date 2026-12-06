/**
 * Centralized error messages and error handling utilities
 * Provides user-friendly error messages for common error scenarios
 *
 * Key principles:
 * - Never expose technical details to users
 * - Always provide actionable guidance
 * - Suggest retry actions for recoverable errors
 */

export type ErrorType =
  | 'network'
  | 'validation'
  | 'authentication'
  | 'authorization'
  | 'payment'
  | 'state_conflict'
  | 'rate_limit'
  | 'not_found'
  | 'server'
  | 'navigation'
  | 'database'
  | 'unknown';

export type ErrorSeverity = 'info' | 'warning' | 'error' | 'critical';

export type ErrorRecoverability =
  | 'recoverable'
  | 'user_actionable'
  | 'auth'
  | 'payment_critical'
  | 'system';

export interface UserFriendlyError {
  type: ErrorType;
  title: string;
  message: string;
  action?: string;
  retryable: boolean;
}

export interface AppErrorClassification extends UserFriendlyError {
  severity: ErrorSeverity;
  recoverability: ErrorRecoverability;
  code: string;
}

const TYPE_CLASSIFICATION: Record<
  ErrorType,
  Pick<AppErrorClassification, 'severity' | 'recoverability' | 'code'>
> = {
  network: { severity: 'warning', recoverability: 'recoverable', code: 'network_error' },
  validation: { severity: 'info', recoverability: 'user_actionable', code: 'validation_error' },
  authentication: { severity: 'warning', recoverability: 'auth', code: 'auth_error' },
  authorization: {
    severity: 'warning',
    recoverability: 'user_actionable',
    code: 'authorization_error',
  },
  payment: { severity: 'critical', recoverability: 'payment_critical', code: 'payment_error' },
  state_conflict: {
    severity: 'warning',
    recoverability: 'user_actionable',
    code: 'state_conflict',
  },
  rate_limit: { severity: 'warning', recoverability: 'recoverable', code: 'rate_limit' },
  not_found: { severity: 'info', recoverability: 'user_actionable', code: 'not_found' },
  server: { severity: 'error', recoverability: 'recoverable', code: 'server_error' },
  navigation: { severity: 'error', recoverability: 'system', code: 'navigation_error' },
  database: { severity: 'error', recoverability: 'recoverable', code: 'database_error' },
  unknown: { severity: 'error', recoverability: 'system', code: 'unknown_error' },
};

function getStableErrorCode(error: any, fallback: string): string {
  if (typeof error?.code === 'string' && error.code.trim().length > 0) {
    return error.code;
  }
  if (typeof error?.errorCode === 'string' && error.errorCode.trim().length > 0) {
    return error.errorCode;
  }
  return fallback;
}

function isClosedBountyApplicationError(error: any): boolean {
  const message = String(error?.message || error?.error || error || '').toLowerCase();
  const code = String(error?.code || '').toLowerCase();

  return (
    message.includes('no longer accepting applications') ||
    message.includes('bounty is no longer available') ||
    (code === '23514' && message.includes('bounty'))
  );
}

/**
 * Patterns for technical error messages that should be sanitized
 */
const TECHNICAL_ERROR_PATTERNS = [
  /Couldn't find.*navigation/i,
  /NavigationContainer/i,
  /NavigationContent/i,
  /PGRST\d+/i, // Supabase/PostgREST error codes
  /JWT\s*(expired|invalid|malformed)/i,
  /supabase/i,
  /postgres/i,
  /ENOTFOUND/i,
  /ECONNRESET/i,
  /socket hang up/i,
  /getaddrinfo/i,
  /certificate/i,
  /SSL/i,
  /TLS/i,
  /sql/i,
  /query/i,
  /column/i,
  /table/i,
  /relation/i,
  /schema/i,
  /foreign key/i,
  /constraint/i,
  /duplicate key/i,
  /violates/i,
  /undefined is not/i,
  /Cannot read property/i,
  /null is not/i,
  /is not a function/i,
  /stack trace/i,
  /at\s+\w+\s+\(/i, // Stack trace patterns
  /\.tsx?:\d+:\d+/i, // File:line:col patterns
  /\.jsx?:\d+:\d+/i,
  /node_modules/i,
  /webpack/i,
  /bundle/i,
  /chunk/i,
  /Stripe error:/i,
  /StripeError/i,
  /sk_live_/i, // Stripe secret key patterns (should never appear, but just in case)
  /sk_test_/i,
  /pk_live_/i,
  /pk_test_/i,
  // Postgres function/trigger failures, e.g. "function public.fn_x(uuid,
  // integer) does not exist" — would otherwise reach the user verbatim via
  // the unknown-error fallback, naming internal functions and signatures.
  /does not exist/i,
  /plpgsql/i,
  /\bpublic\.\w+/i,
  /\bfn_\w+/i,
  // Developer hints some services append (API hosts, env var names).
  /Hint:/,
  /EXPO_PUBLIC_/,
  // Transport and SDK wrappers that reached users verbatim (2026-12-04
  // audit): invokePayments' "Request failed (500): …", supabase-js
  // FunctionsHttpError, GoTrue AuthApiError, JSON parse failures on HTML
  // error pages, and bare HTTP status strings.
  /Request failed \(\d{3}\)/i,
  /\bHTTP \d{3}\b/,
  /non-2xx/i,
  /Edge Function/i,
  /FunctionsHttpError|FunctionsFetchError|FunctionsRelayError/,
  /AuthApiError|AuthRetryableFetchError|AuthSessionMissingError/,
  /JSON Parse error|Unexpected token|is not valid JSON/i,
  /\bTypeError\b|\bReferenceError\b|\bSyntaxError\b/,
  /\bAbortError\b|^Aborted$/i,
  /\bERR_[A-Z_]+\b/,
  /\b[a-z]+(_[a-z]+){2,}\b/, // snake_case server codes like submission_review_transition_not_allowed
];

/**
 * Check if an error message contains technical details that should be hidden
 */
function containsTechnicalDetails(message: string): boolean {
  if (!message || typeof message !== 'string') return false;
  return TECHNICAL_ERROR_PATTERNS.some(pattern => pattern.test(message));
}

/**
 * Strings, numeric codes and non-string messages all reach this module from
 * catch blocks; `code.startsWith` on a number used to throw inside the
 * classifier itself. Error instances keep their identity when nothing needs
 * coercing (spreading one would drop its non-enumerable message).
 */
function coerceErrorInput(input: any): any {
  if (typeof input === 'string') return { message: input };
  if (!input || typeof input !== 'object') return input;
  const badMessage = input.message !== undefined && input.message !== null && typeof input.message !== 'string';
  const badCode = input.code !== undefined && input.code !== null && typeof input.code !== 'string';
  if (!badMessage && !badCode) return input;
  return {
    ...input,
    name: input.name,
    message: badMessage ? String(input.message) : input.message,
    code: badCode ? String(input.code) : input.code,
  };
}

/**
 * The server's own sentence from an invokePayments-style message
 * ("Request failed (409): This bounty was already accepted"), when it is safe
 * to show. Undefined for anything technical.
 */
function serverMessageOf(error: any): string | undefined {
  const raw = typeof error?.message === 'string' ? error.message : '';
  const stripped = raw.replace(/^Request failed \(\d{3}\):\s*/i, '').trim();
  if (!stripped || /^HTTP \d{3}$/.test(stripped) || containsTechnicalDetails(stripped)) return undefined;
  return stripped;
}

function hasStripeDeclineDetail(error: any): boolean {
  const code = String(error?.code ?? '');
  return (
    error?.type === 'card_error' ||
    error?.decline_code !== undefined ||
    error?.declineCode !== undefined ||
    code in PAYMENT_ERROR_MESSAGES
  );
}

function userFriendlyErrorForStatus(status: number, error: any): UserFriendlyError | undefined {
  const server = serverMessageOf(error);
  if (status === 401) {
    return {
      type: 'authentication',
      title: 'Session Expired',
      message: 'Your session has expired. Please sign in again to continue.',
      action: 'Sign In',
      retryable: false,
    };
  }
  if (status === 403) {
    return {
      type: 'authorization',
      title: 'Access Denied',
      message: server ?? "You don't have permission to perform this action.",
      action: 'Go Back',
      retryable: false,
    };
  }
  if (status === 404 || status === 410) {
    return {
      type: 'not_found',
      title: 'Not Found',
      message: server ?? 'This is no longer available. It may have been removed.',
      action: 'Go Back',
      retryable: false,
    };
  }
  if (status === 408) {
    return {
      type: 'network',
      title: 'Request Timeout',
      message: 'The request is taking too long. Please check your connection and try again.',
      action: 'Retry',
      retryable: true,
    };
  }
  if (status === 409) {
    return {
      type: 'state_conflict',
      title: 'Already Changed',
      message: server ?? 'This was already changed. Refresh to see the latest.',
      action: 'Refresh',
      retryable: false,
    };
  }
  if (status === 413) {
    return {
      type: 'validation',
      title: 'Too Large',
      message: 'That file is too large. Choose a smaller one and try again.',
      action: 'Fix Input',
      retryable: false,
    };
  }
  if (status === 400 || status === 422) {
    return {
      type: 'validation',
      title: 'Check Your Details',
      message: server ?? 'Please check your input and try again.',
      action: 'Fix Input',
      retryable: false,
    };
  }
  if (status === 429) {
    return {
      type: 'rate_limit',
      title: 'Please Slow Down',
      message: "You've made too many requests. Wait a minute and try again.",
      action: 'Wait & Retry',
      retryable: true,
    };
  }
  if (status >= 500) {
    return {
      type: 'server',
      title: 'Server Error',
      message: 'Something went wrong on our end. Please try again in a few moments.',
      action: 'Try Later',
      retryable: true,
    };
  }
  return undefined;
}

/**
 * Sanitize an error message to remove technical details for production
 * In development mode, technical details may be shown for debugging
 */
export function sanitizeErrorMessage(error: any): string {
  const message = error?.message || error?.error || String(error);

  // Check if message contains technical details
  if (containsTechnicalDetails(message)) {
    return 'An unexpected error occurred. Please try again or contact support if the problem persists.';
  }

  return message;
}

/**
 * Convert technical error to user-friendly error message
 */
export function getUserFriendlyError(input: any): UserFriendlyError {
  const error = coerceErrorInput(input);
  const errorMessage = error?.message || '';
  const errorCode = error?.code || '';

  // Wallet top-up under $0.50, caught before any network call
  // (hooks/use-wallet-deposit.ts). Its message is already the copy to show.
  if (errorCode === 'amount_below_minimum' && errorMessage) {
    return {
      type: 'validation',
      title: 'Amount too low',
      message: errorMessage,
      retryable: false,
    };
  }

  if (isClosedBountyApplicationError(error)) {
    return {
      type: 'state_conflict',
      title: 'Bounty No Longer Available',
      message:
        'This bounty is no longer accepting applications. Refresh the listing to see the latest status.',
      action: 'Refresh',
      retryable: false,
    };
  }

  // Edge-function responses (invokePayments, raw fetch wrappers) carry an
  // HTTP status and type 'api_error', which the Stripe check below would
  // otherwise claim: a 401 read as "payment service temporarily
  // unavailable". The status is the better signal unless Stripe itself
  // declined something.
  const httpStatus = typeof error?.status === 'number' ? error.status : undefined;
  if (httpStatus !== undefined && httpStatus >= 400 && !hasStripeDeclineDetail(error)) {
    const fromStatus = userFriendlyErrorForStatus(httpStatus, error);
    if (fromStatus) return fromStatus;
  }

  // Navigation context errors (React Navigation)
  if (
    errorMessage.includes('navigation') ||
    errorMessage.includes('NavigationContainer') ||
    errorMessage.includes('NavigationContent') ||
    errorMessage.includes("Couldn't find")
  ) {
    return {
      type: 'navigation',
      title: 'Navigation Error',
      message: 'Unable to navigate. Please restart the app and try again.',
      action: 'Restart App',
      retryable: false,
    };
  }

  // Supabase-specific errors
  if (isSupabaseError(error)) {
    return getSupabaseUserFriendlyError(error);
  }

  // Stripe-specific errors
  if (isStripeError(error)) {
    return getStripeUserFriendlyError(error);
  }

  // Network errors - with clearer retry guidance
  if (
    errorMessage.includes('Network request failed') ||
    errorCode === 'ECONNREFUSED' ||
    errorCode === 'ENOTFOUND' ||
    errorCode === 'ECONNRESET' ||
    errorMessage.includes('Failed to fetch') ||
    errorMessage.includes('network') ||
    errorMessage.includes('socket hang up')
  ) {
    return {
      type: 'network',
      title: 'Connection Error',
      message: 'Unable to connect. Check your internet connection, then tap Retry.',
      action: 'Retry',
      retryable: true,
    };
  }

  // Timeout errors - with clear retry action
  if (errorMessage.includes('timeout') || errorCode === 'ETIMEDOUT') {
    return {
      type: 'network',
      title: 'Request Timeout',
      message: 'The request is taking too long. Please check your connection and try again.',
      action: 'Retry',
      retryable: true,
    };
  }

  // Authentication errors
  if (
    error?.status === 401 ||
    errorMessage.includes('Unauthorized') ||
    errorMessage.includes('unauthenticated')
  ) {
    return {
      type: 'authentication',
      title: 'Session Expired',
      message: 'Your session has expired. Please sign in again to continue.',
      action: 'Sign In',
      retryable: false,
    };
  }

  // Authorization errors
  if (
    error?.status === 403 ||
    errorMessage.includes('Forbidden') ||
    errorMessage.includes('permission')
  ) {
    return {
      type: 'authorization',
      title: 'Access Denied',
      message: "You don't have permission to perform this action.",
      action: 'Go Back',
      retryable: false,
    };
  }

  // Not found errors
  if (error?.status === 404 || errorMessage.toLowerCase().includes('not found')) {
    return {
      type: 'not_found',
      title: 'Not Found',
      message:
        'The requested item could not be found. It may have been removed or is no longer available.',
      action: 'Go Back',
      retryable: false,
    };
  }

  // Rate limiting - with clear wait guidance
  if (
    error?.status === 429 ||
    errorMessage.toLowerCase().includes('rate limit') ||
    errorMessage.includes('too many requests')
  ) {
    return {
      type: 'rate_limit',
      title: 'Please Slow Down',
      message: "You've made too many requests. Wait a minute and try again.",
      action: 'Wait & Retry',
      retryable: true,
    };
  }

  // Payment errors
  if (
    error?.type === 'card_error' ||
    error?.type === 'payment_error' ||
    errorMessage.toLowerCase().includes('payment')
  ) {
    return getPaymentUserFriendlyError(error);
  }

  // Validation errors
  if (error?.status === 400 || error?.type === 'validation') {
    // Sanitize validation messages that might contain technical details
    const safeMessage = containsTechnicalDetails(errorMessage)
      ? 'Please check your input and try again.'
      : errorMessage || 'Please check your input and try again.';
    return {
      type: 'validation',
      title: 'Validation Error',
      message: safeMessage,
      action: 'Fix Input',
      retryable: true,
    };
  }

  // Server errors
  if (
    error?.status >= 500 ||
    errorMessage.includes('Internal Server Error') ||
    errorMessage.includes('500')
  ) {
    return {
      type: 'server',
      title: 'Server Error',
      message: 'Something went wrong on our end. Please try again in a few moments.',
      action: 'Try Later',
      retryable: true,
    };
  }

  // Generic unknown error - always sanitize
  const sanitizedMessage = sanitizeErrorMessage(error);
  return {
    type: 'unknown',
    title: 'Something Went Wrong',
    message:
      sanitizedMessage === errorMessage
        ? errorMessage || 'An unexpected error occurred. Please try again.'
        : sanitizedMessage,
    action: 'Try Again',
    retryable: true,
  };
}

/**
 * Classify an error for logging, analytics, and user presentation. This keeps
 * the UI from parsing backend strings while preserving stable diagnostic fields.
 */
export function classifyError(error: any): AppErrorClassification {
  const userError = getUserFriendlyError(error);
  const defaults = TYPE_CLASSIFICATION[userError.type];
  return {
    ...userError,
    ...defaults,
    code: isClosedBountyApplicationError(error)
      ? 'bounty_not_accepting_applications'
      : getStableErrorCode(error, defaults.code),
  };
}

/**
 * Check if error is a Supabase error
 */
function isSupabaseError(error: any): boolean {
  if (!error) return false;
  const message = error?.message || '';
  const code = String(error?.code ?? '');
  // Five-character SQLSTATEs only: a bare '422' or '429' (HTTP status
  // stringified as a code by invokePayments) is not a Postgres error.
  const sqlState = /^(22|23|42)[0-9A-Z]{3}$/.test(code);

  return (
    message.toLowerCase().includes('supabase') ||
    message.includes('PGRST') ||
    code.startsWith('PGRST') ||
    sqlState ||
    error?.hint !== undefined ||
    error?.details !== undefined ||
    message.includes('row-level security') ||
    message.includes('JWT')
  );
}

/**
 * Get user-friendly error for Supabase errors
 */
function getSupabaseUserFriendlyError(error: any): UserFriendlyError {
  const message = error?.message || '';
  const code = error?.code || '';

  // JWT/Session errors
  if (message.includes('JWT') || message.includes('token')) {
    return {
      type: 'authentication',
      title: 'Session Expired',
      message: 'Your session has expired. Please sign in again.',
      action: 'Sign In',
      retryable: false,
    };
  }

  // Row-level security / permission errors
  if (message.includes('row-level security') || message.includes('policy') || code === '42501') {
    return {
      type: 'authorization',
      title: 'Access Denied',
      message: "You don't have permission to access this data.",
      action: 'Go Back',
      retryable: false,
    };
  }

  // Unique constraint violations (e.g., duplicate email)
  if (code === '23505' || message.includes('duplicate') || message.includes('unique')) {
    return {
      type: 'validation',
      title: 'Already Exists',
      message: 'This information is already in use. Please try with different details.',
      action: 'Change Input',
      retryable: true,
    };
  }

  // Foreign key violations
  if (code === '23503' || message.includes('foreign key')) {
    return {
      type: 'validation',
      title: 'Invalid Reference',
      message: "The referenced item doesn't exist or has been removed.",
      action: 'Go Back',
      retryable: false,
    };
  }

  // Not found in database
  if (code === 'PGRST116' || message.includes('no rows')) {
    return {
      type: 'not_found',
      title: 'Not Found',
      message: 'The requested item could not be found.',
      action: 'Go Back',
      retryable: false,
    };
  }

  // Connection/network errors to database
  if (message.includes('connection') || message.includes('ECONNREFUSED')) {
    return {
      type: 'network',
      title: 'Connection Error',
      message: 'Unable to connect to the service. Please check your connection and try again.',
      action: 'Retry',
      retryable: true,
    };
  }

  // Default database error
  return {
    type: 'database',
    title: 'Service Error',
    message: 'We encountered an issue processing your request. Please try again.',
    action: 'Try Again',
    retryable: true,
  };
}

/**
 * Check if error is a Stripe error
 */
function isStripeError(error: any): boolean {
  if (!error) return false;
  const message = error?.message || '';
  const type = error?.type || '';

  // Check for Stripe-specific error types
  const stripeErrorTypes = [
    'card_error',
    'invalid_request_error',
    'api_error',
    'authentication_error',
    'rate_limit_error',
    'idempotency_error',
    'invalid_grant',
  ];

  return (
    stripeErrorTypes.includes(type) ||
    type.includes('stripe') ||
    type.includes('card') ||
    message.includes('Stripe') ||
    message.includes('StripeError') ||
    error?.decline_code !== undefined ||
    error?.payment_intent !== undefined ||
    error?.charge !== undefined
  );
}

/**
 * Get user-friendly error for Stripe errors
 */
function getStripeUserFriendlyError(error: any): UserFriendlyError {
  const code = error?.code || error?.decline_code || '';
  const type = error?.type || '';

  // Card errors. A decline relayed by our backend arrives as type
  // 'api_error' with the decline in `decline_code`/`code`; it is still the
  // payer's card, not an outage.
  if (
    type === 'card_error' ||
    type.includes('card') ||
    error?.decline_code !== undefined ||
    (code in PAYMENT_ERROR_MESSAGES && code !== 'authentication_required')
  ) {
    return getPaymentUserFriendlyError(error);
  }

  // Authentication required (3D Secure, etc.)
  if (code === 'authentication_required') {
    return {
      type: 'payment',
      title: 'Verification Required',
      message: 'Your bank requires additional verification. Please complete the authentication.',
      action: 'Verify',
      retryable: true,
    };
  }

  // Rate limit
  if (type === 'rate_limit_error') {
    return {
      type: 'rate_limit',
      title: 'Please Wait',
      message: 'Too many payment attempts. Please wait a moment and try again.',
      action: 'Wait & Retry',
      retryable: true,
    };
  }

  // Invalid request (usually developer error, but show user-friendly message)
  if (type === 'invalid_request_error') {
    return {
      type: 'validation',
      title: 'Invalid Request',
      message: 'There was an issue with your payment details. Please check and try again.',
      action: 'Check Details',
      retryable: true,
    };
  }

  // API errors
  if (type === 'api_error') {
    return {
      type: 'server',
      title: 'Payment Service Error',
      message: 'The payment service is temporarily unavailable. Please try again shortly.',
      action: 'Try Later',
      retryable: true,
    };
  }

  // Default Stripe error
  return {
    type: 'payment',
    title: 'Payment Error',
    message: 'Unable to process payment. Please check your payment method and try again.',
    action: 'Try Again',
    retryable: true,
  };
}

/**
 * Get user-friendly error for payment errors
 */
function getPaymentUserFriendlyError(error: any): UserFriendlyError {
  const code = error?.code || error?.decline_code || '';

  // Use specific payment error messages if available
  const specificMessage = PAYMENT_ERROR_MESSAGES[code as keyof typeof PAYMENT_ERROR_MESSAGES];
  if (specificMessage) {
    return {
      type: 'payment',
      title: 'Payment Failed',
      message: specificMessage,
      action: 'Try Again',
      retryable: true,
    };
  }

  return {
    type: 'payment',
    title: 'Payment Error',
    message: 'Unable to process your payment. Please check your payment details and try again.',
    action: 'Try Again',
    retryable: true,
  };
}

/**
 * Get user-friendly validation error message
 */
export function getValidationError(field: string, error: string): string {
  const fieldName = field.charAt(0).toUpperCase() + field.slice(1);

  if (error.includes('required')) {
    return `${fieldName} is required`;
  }
  if (error.includes('email')) {
    return 'Please enter a valid email address';
  }
  if (error.includes('password')) {
    return 'Password must be at least 8 characters';
  }
  if (error.includes('min')) {
    const match = error.match(/\d+/);
    const min = match ? match[0] : '';
    return `${fieldName} must be at least ${min} characters`;
  }
  if (error.includes('max')) {
    const match = error.match(/\d+/);
    const max = match ? match[0] : '';
    return `${fieldName} must be no more than ${max} characters`;
  }

  return error;
}

/**
 * Payment error messages
 */
export const PAYMENT_ERROR_MESSAGES = {
  card_declined:
    'Your card was declined. Please check your card details or try a different payment method.',
  insufficient_funds: 'Your card has insufficient funds. Please use a different payment method.',
  expired_card: 'Your card has expired. Please update your payment method.',
  incorrect_cvc: 'The security code (CVC) you entered is incorrect.',
  processing_error: 'An error occurred while processing your payment. Please try again.',
  invalid_amount: 'The payment amount is invalid. Please check and try again.',
  authentication_required:
    'Additional authentication is required. Please complete the verification process.',
  generic: 'Payment failed. Please check your payment details and try again.',
} as const;

/**
 * Get payment-specific error message
 */
export function getPaymentErrorMessage(error: any): string {
  const code = error?.code || error?.decline_code;

  if (code in PAYMENT_ERROR_MESSAGES) {
    return PAYMENT_ERROR_MESSAGES[code as keyof typeof PAYMENT_ERROR_MESSAGES];
  }

  return PAYMENT_ERROR_MESSAGES.generic;
}
