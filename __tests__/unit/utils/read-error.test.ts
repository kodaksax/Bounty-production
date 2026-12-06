/**
 * normalizeReadError: a read whose answer never arrived is a connection
 * problem, whatever shape the transport failure took.
 */
import { COPY, isAppError, normalizeError } from '../../../lib/utils/app-error';
import { normalizeReadError, toThrownAppError } from '../../../lib/utils/read-error';

describe('normalizeReadError', () => {
  it('reads a supabase-js fetch failure (details/hint set) as a network error, not a database one', () => {
    const dropped = {
      message: 'TypeError: Network request failed',
      details: 'TypeError: Network request failed\n    at fetch',
      hint: '',
      code: '',
    };
    const e = normalizeReadError(dropped, { operation: 'feed.load', workflow: 'bounty' });
    expect(e.category).toBe('network');
    expect(e.message).toBe(COPY.network);
    expect(e.retryable).toBe(true);
    expect(e.outcome).toBe('failed');
    expect(e.operation).toBe('feed.load');
    expect(e.cause).toBe(dropped);
  });

  it('reads withTimeout\'s "timed out after 15000ms" as a timeout, not a server 500', () => {
    const e = normalizeReadError(new Error('Network request timed out after 15000ms'));
    expect(e.category).toBe('network');
    expect(e.message).toBe(COPY.timeout);
  });

  it('leaves a real server refusal to normalizeError', () => {
    const rls = { message: 'new row violates row-level security policy', code: '42501', details: null, hint: null };
    expect(normalizeReadError(rls).category).toBe(normalizeError(rls, { kind: 'read' }).category);
    expect(normalizeReadError(rls).category).not.toBe('network');
  });

  it('passes an AppError through unchanged', () => {
    const first = normalizeReadError(new Error('Network request failed'), { operation: 'a' });
    expect(normalizeReadError(first, { operation: 'b' }).correlationId).toBe(first.correlationId);
  });
});

describe('toThrownAppError', () => {
  it('is an Error whose message is the user copy and which normalizes to itself', () => {
    const appError = normalizeReadError(new Error('Network request failed'), { operation: 'x' });
    const thrown = toThrownAppError(appError);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).toBe(COPY.network);
    expect(isAppError(thrown)).toBe(true);
    expect(normalizeError(thrown).correlationId).toBe(appError.correlationId);
  });
});
