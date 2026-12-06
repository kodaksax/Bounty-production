/**
 * Regression tests for the 2026-12-04 classifier fixes: HTTP status before the
 * Stripe branch for edge-function errors, SQLSTATE-only database detection,
 * and inputs that used to throw or pass through raw.
 */
import { classifyError, getUserFriendlyError } from '../../../lib/utils/error-messages';

// The shape lib/services/stripe-internal.ts fetchEdgeFunction throws.
function edgeError(status: number, body: string, code?: string) {
  return {
    type: 'api_error',
    code: code ?? String(status),
    status,
    requestId: 'payments_test',
    message: `Request failed (${status}): ${body}`,
  };
}

describe('edge-function errors are classified by HTTP status', () => {
  it('401 is an expired session, not "payment service unavailable"', () => {
    const result = getUserFriendlyError(edgeError(401, 'Invalid JWT'));
    expect(result.type).toBe('authentication');
    expect(result.message).not.toMatch(/payment service/i);
  });

  it('403 is authorization', () => {
    expect(getUserFriendlyError(edgeError(403, 'Forbidden')).type).toBe('authorization');
  });

  it('409 is a conflict and keeps a readable server sentence', () => {
    const result = getUserFriendlyError(edgeError(409, 'This bounty was already accepted.'));
    expect(result.type).toBe('state_conflict');
    expect(result.message).toBe('This bounty was already accepted.');
    expect(result.retryable).toBe(false);
  });

  it('400 keeps the server sentence but never the "Request failed" wrapper', () => {
    const result = getUserFriendlyError(edgeError(400, 'Amount must be at least $0.50.'));
    expect(result.type).toBe('validation');
    expect(result.message).toBe('Amount must be at least $0.50.');
  });

  it('400 with a technical body falls back to generic copy', () => {
    const result = getUserFriendlyError(
      edgeError(400, 'new row for relation "bounties" violates check constraint "x"')
    );
    expect(result.message).toBe('Please check your input and try again.');
  });

  it('429 is rate limiting, not a database error', () => {
    expect(getUserFriendlyError(edgeError(429, 'Too many')).type).toBe('rate_limit');
    expect(classifyError(edgeError(429, 'Too many')).type).toBe('rate_limit');
  });

  it('422 is validation, not a Postgres 42xxx error', () => {
    expect(getUserFriendlyError(edgeError(422, 'Unprocessable')).type).toBe('validation');
  });

  it('5xx is a retryable server error', () => {
    const result = getUserFriendlyError(edgeError(503, 'upstream'));
    expect(result.type).toBe('server');
    expect(result.retryable).toBe(true);
  });

  it('a Stripe decline carried on a 402 still reads as a payment failure', () => {
    const result = getUserFriendlyError({ ...edgeError(402, 'Your card was declined.', 'card_declined'), decline_code: 'generic_decline' });
    expect(result.type).toBe('payment');
  });
});

describe('inputs that used to break the classifier', () => {
  it('does not throw on a numeric code', () => {
    expect(() => getUserFriendlyError({ code: 500, message: 'x' })).not.toThrow();
  });

  it('does not throw on a non-string message', () => {
    expect(() => getUserFriendlyError({ message: { nested: true } })).not.toThrow();
  });

  it('classifies plain strings instead of passing them through', () => {
    expect(getUserFriendlyError('Network request failed').type).toBe('network');
  });

  it('still recognises real SQLSTATEs', () => {
    expect(getUserFriendlyError({ code: '23505', message: 'duplicate key value' }).title).toBe('Already Exists');
    expect(getUserFriendlyError({ code: '42501', message: 'permission denied' }).type).toBe('authorization');
  });

  it.each([
    'Edge Function returned a non-2xx status code',
    'AuthApiError: Token has expired or is invalid',
    'JSON Parse error: Unexpected character: <',
    'submission_review_transition_not_allowed: rejected -> approved',
  ])('never shows %p to the user', raw => {
    expect(getUserFriendlyError(new Error(raw)).message).not.toBe(raw);
  });

  it('still passes through human copy a service threw on purpose', () => {
    const copy = 'Your draft is saved. Add a title to continue.';
    expect(getUserFriendlyError(new Error(copy)).message).toBe(copy);
  });
});
