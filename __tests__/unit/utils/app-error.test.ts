import {
  COPY,
  errorFromResult,
  isAppError,
  isTransportFailure,
  isUserCancellation,
  normalizeError,
  unwrapFunctionsError,
} from '../../../lib/utils/app-error';

describe('normalizeError', () => {
  it('returns a complete AppError for a thrown Error', () => {
    const err = normalizeError(new Error('boom'), { operation: 'bounty.publish', workflow: 'bounty' });
    expect(isAppError(err)).toBe(true);
    expect(err).toMatchObject({
      category: 'unknown',
      outcome: 'failed',
      operation: 'bounty.publish',
      workflow: 'bounty',
      message: COPY.unexpected,
    });
    expect(err.correlationId).toMatch(/^bounty_/);
    expect(err.diagnostic).toContain('boom');
  });

  it('never shows raw Postgres text to the user', () => {
    const err = normalizeError({
      code: '42883',
      message: 'function public.fn_secret(uuid) does not exist',
      details: null,
      hint: 'No function matches',
    });
    expect(err.category).toBe('database');
    expect(err.message).not.toMatch(/fn_secret|function|public\./);
    expect(err.diagnostic).toContain('fn_secret');
  });

  it('maps RLS and 401 to authorization and authentication', () => {
    expect(normalizeError({ code: '42501', message: 'new row violates row-level security policy' }).category).toBe(
      'authorization'
    );
    const auth = normalizeError({ status: 401, message: 'Unauthorized' });
    expect(auth.category).toBe('authentication');
    expect(auth.message).toBe(COPY.sessionExpired);
    expect(auth.action).toBe('Sign in');
  });

  it('maps 409 to conflict and 410 to unavailable', () => {
    expect(normalizeError({ status: 409, message: 'already accepted' }).category).toBe('conflict');
    expect(normalizeError({ status: 410, message: 'gone' }).category).toBe('unavailable');
  });

  it('uses the caller category hint only for opaque server/database/unknown errors', () => {
    expect(normalizeError(new Error('upload broke'), { category: 'storage' }).category).toBe('storage');
    // A network failure stays a network failure even inside an upload.
    expect(normalizeError(new Error('Network request failed'), { category: 'storage' }).category).toBe('network');
  });

  it('uses workflow copy for opaque failures but keeps specific copy for actionable ones', () => {
    const userMessage = "Your bounty wasn't published. Your information is still here. Please try again.";
    expect(normalizeError(new Error('Internal Server Error'), { userMessage }).message).toBe(userMessage);
    const declined = normalizeError({ type: 'card_error', code: 'card_declined', message: 'declined' }, { userMessage });
    expect(declined.message).not.toBe(userMessage);
    expect(declined.category).toBe('payment');
  });

  describe('reads vs writes on a dropped connection', () => {
    const dropped = { type: 'network_error', code: 'NETWORK_ERROR', message: 'Network request failed' };

    it('a read simply failed and can be retried', () => {
      const err = normalizeError(dropped, { kind: 'read' });
      expect(err.outcome).toBe('failed');
      expect(err.retryable).toBe(true);
      expect(err.message).toBe(COPY.network);
    });

    it('a write has an unknown outcome and is not blindly retryable', () => {
      const err = normalizeError(dropped, { kind: 'write' });
      expect(err.outcome).toBe('unknown');
      expect(err.retryable).toBe(false);
      expect(err.severity).toBe('warning');
    });

    it('an idempotent write may be retried', () => {
      expect(normalizeError(dropped, { kind: 'write', idempotent: true }).retryable).toBe(true);
    });

    it('a payment timeout is critical, unknown, and never claims money did or did not move', () => {
      const err = normalizeError({ type: 'network_error', code: 'TIMEOUT', message: 'timed out' }, { kind: 'payment' });
      expect(err).toMatchObject({ outcome: 'unknown', severity: 'critical', category: 'payment', retryable: false });
      expect(err.message).not.toMatch(/not charged|was charged|no charge|refunded|succeeded|failed/i);
      expect(err.action).toBe('Check status');
    });

    it('a request refused before sending (offline pre-check) did fail', () => {
      const offline = Object.assign(new Error('No internet connection. Please check your network settings and try again.'), {
        name: 'NetworkError',
      });
      expect(normalizeError(offline, { kind: 'payment' }).outcome).toBe('failed');
    });

    it('a read that timed out is a connection problem, not a server error', () => {
      // withTimeout's message contains "500"; it used to classify as server.
      const err = normalizeError(new Error('Network request timed out after 15000ms'), { kind: 'read' });
      expect(err.category).toBe('network');
      expect(err.message).toBe(COPY.timeout);
      expect(err.retryable).toBe(true);
    });

    it('a supabase-js wrapped fetch failure is a connection problem, not a database error', () => {
      const err = normalizeError(
        { message: 'TypeError: Network request failed', details: 'x', hint: '', code: '' },
        { kind: 'read' }
      );
      expect(err.category).toBe('network');
      expect(err.code).toBe('network_error');
    });
  });

  it('treats user cancellations as cancelled, never as failures', () => {
    for (const cancel of [
      { code: 'Canceled', message: 'The payment flow has been canceled' },
      { code: 'ERR_REQUEST_CANCELED' },
      { code: 'SIGN_IN_CANCELLED' },
    ]) {
      const err = normalizeError(cancel, { kind: 'payment' });
      expect(err.outcome).toBe('cancelled');
      expect(err.severity).toBe('info');
    }
  });

  it('does not treat a card decline as a critical incident', () => {
    const err = normalizeError({ type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds' }, { kind: 'payment' });
    expect(err.severity).toBe('warning');
    expect(err.outcome).toBe('failed');
  });

  it('keeps a backend request id as the correlation id', () => {
    const err = normalizeError({ type: 'api_error', status: 500, code: '500', requestId: 'payments_abc', message: 'x' });
    expect(err.correlationId).toBe('payments_abc');
  });

  it('redacts secrets from the diagnostic', () => {
    const err = normalizeError(new Error('bad token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefgh for a@b.co'));
    expect(err.diagnostic).not.toContain('eyJ');
    expect(err.diagnostic).not.toContain('a@b.co');
  });

  it('is idempotent on an AppError and fills missing context', () => {
    const first = normalizeError(new Error('x'));
    const second = normalizeError(first, { operation: 'later.op' });
    expect(second.correlationId).toBe(first.correlationId);
    expect(second.operation).toBe('later.op');
  });
});

describe('helpers', () => {
  it('isTransportFailure recognises the shapes the app throws', () => {
    expect(isTransportFailure({ type: 'network_error' })).toBe(true);
    expect(isTransportFailure({ name: 'AbortError' })).toBe(true);
    expect(isTransportFailure(new Error('Failed to fetch'))).toBe(true);
    expect(isTransportFailure({ code: '23505', message: 'duplicate key' })).toBe(false);
  });

  it('isUserCancellation ignores ordinary failures', () => {
    expect(isUserCancellation({ code: 'Failed', message: 'Card declined' })).toBe(false);
  });

  it('errorFromResult reads supabase-style and success:false results', () => {
    expect(errorFromResult({ error: null })).toBeNull();
    expect(errorFromResult({ error: { code: '23505', message: 'duplicate key value' } })?.category).toBe('validation');
    expect(errorFromResult({ success: false })?.outcome).toBe('failed');
    expect(errorFromResult(null)?.outcome).toBe('failed');
  });

  it('unwrapFunctionsError reads the edge function body', async () => {
    const response = {
      status: 409,
      clone() {
        return this;
      },
      json: async () => ({ error: 'Bounty already accepted', code: 'already_accepted', requestId: 'req_1' }),
    };
    const unwrapped: any = await unwrapFunctionsError({
      name: 'FunctionsHttpError',
      message: 'Edge Function returned a non-2xx status code',
      context: response,
    });
    expect(unwrapped).toMatchObject({ status: 409, code: 'already_accepted', requestId: 'req_1' });
    const err = normalizeError(unwrapped);
    expect(err.category).toBe('conflict');
    expect(err.correlationId).toBe('req_1');
  });

  it('unwrapFunctionsError passes other errors through', async () => {
    const e = new Error('x');
    expect(await unwrapFunctionsError(e)).toBe(e);
  });
});
