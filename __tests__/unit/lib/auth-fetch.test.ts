/**
 * Regression tests for lib/utils/auth-fetch.ts — authFetchWithTimeout
 *
 * These tests verify the production bug fix described in the PR:
 *   "Add auth request timeout handling and session cleanup"
 *
 * The root cause: auth-js holds `lockAcquired` while refreshing a token.
 * With no fetch timeout, a stalled /auth/v1/token request squats the lock
 * indefinitely, causing every subsequent auth call (including signInWithPassword)
 * to queue behind it and eventually time out too.
 *
 * The fix: `authFetchWithTimeout` retries one /auth/v1/* fetch after a 6 s
 * timeout so a stalled refresh releases the auth lock within the auth-stage
 * budget.
 *
 * Tests here:
 *  - Writes, RPCs, Storage and Edge Functions are forwarded without a timeout
 *  - PostgREST reads are given up on after READ_FETCH_TIMEOUT_MS
 *  - Auth URLs get a 6 s AbortController timeout with one retry
 *  - A timed-out fetch is aborted (AbortError)
 *  - The timeout is cleared if the fetch completes before the deadline
 *  - A caller-supplied AbortSignal is forwarded into the controller
 *  - An already-aborted caller signal is respected immediately
 *  - The caller signal listener is cleaned up after the fetch settles
 */

jest.useFakeTimers();

// Mock posthog before importing auth-fetch so the direct import doesn't blow up
// in the test environment (PostHog requires a network key and native SDKs).
jest.mock('../../../lib/posthog', () => ({
  capture: jest.fn(),
}));

import {
    AUTH_FETCH_MAX_ATTEMPTS,
    AUTH_FETCH_TIMEOUT_MS,
    READ_FETCH_TIMEOUT_MS,
    authFetchWithTimeout,
    isAuthUrl,
} from '../../../lib/utils/auth-fetch';
import { isTransportFailure } from '../../../lib/utils/app-error';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Make a fake Response so we don't need the real fetch. */
function fakeResponse(status = 200): Response {
  return { status, ok: status < 400 } as unknown as Response;
}

// ---------------------------------------------------------------------------
// isAuthUrl
// ---------------------------------------------------------------------------

describe('isAuthUrl', () => {
  it('returns true for GoTrue /auth/v1/ URLs', () => {
    expect(isAuthUrl('https://abcdef.supabase.co/auth/v1/token')).toBe(true);
    expect(isAuthUrl('https://abcdef.supabase.co/auth/v1/user')).toBe(true);
  });

  it('returns false for non-auth URLs', () => {
    expect(isAuthUrl('https://abcdef.supabase.co/rest/v1/bounties')).toBe(false);
    expect(isAuthUrl('https://abcdef.supabase.co/storage/v1/object')).toBe(false);
    expect(isAuthUrl('/rest/v1/bounties')).toBe(false);
  });

  it('returns false for non-string inputs', () => {
    expect(isAuthUrl(null)).toBe(false);
    expect(isAuthUrl(undefined)).toBe(false);
    expect(isAuthUrl(42)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// authFetchWithTimeout — non-auth URLs
// ---------------------------------------------------------------------------

describe('authFetchWithTimeout — non-auth URLs', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllMocks();
  });

  it('passes non-auth requests straight through to global.fetch without an AbortController', async () => {
    const mockFetch = jest.fn().mockResolvedValue(fakeResponse(200));
    global.fetch = mockFetch;

    const url = 'https://abcdef.supabase.co/storage/v1/object/photos/a.jpg';
    const init = { method: 'GET' };
    await authFetchWithTimeout(url, init);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    // The original init object is passed unchanged — no signal injected.
    expect(mockFetch).toHaveBeenCalledWith(url, init);
  });

  it('handles Request objects whose url is not an auth URL', async () => {
    const mockFetch = jest.fn().mockResolvedValue(fakeResponse(200));
    global.fetch = mockFetch;

    const req = { url: 'https://example.com/functions/v1/wallet' } as Request;
    await authFetchWithTimeout(req);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(req, {});
  });
});

// ---------------------------------------------------------------------------
// authFetchWithTimeout — auth URLs: happy path
// ---------------------------------------------------------------------------

describe('authFetchWithTimeout — auth URLs (happy path)', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllTimers();
    jest.clearAllMocks();
  });

  it('resolves when the fetch completes before the timeout', async () => {
    const mockFetch = jest.fn().mockResolvedValue(fakeResponse(200));
    global.fetch = mockFetch;

    const promise = authFetchWithTimeout('https://abcdef.supabase.co/auth/v1/token', {
      method: 'POST',
    });

    // Complete before advancing timers
    const result = await promise;
    expect(result.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('injects a signal into the fetch init for auth URLs', async () => {
    const mockFetch = jest.fn().mockResolvedValue(fakeResponse(200));
    global.fetch = mockFetch;

    await authFetchWithTimeout('https://abcdef.supabase.co/auth/v1/user');

    const callArgs = mockFetch.mock.calls[0];
    const passedInit = callArgs[1];
    expect(passedInit.signal).toBeDefined();
    expect(passedInit.signal).toBeInstanceOf(AbortSignal);
  });

  it('clears the timeout after the fetch settles (no dangling timers)', async () => {
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
    const mockFetch = jest.fn().mockResolvedValue(fakeResponse(200));
    global.fetch = mockFetch;

    await authFetchWithTimeout('https://abcdef.supabase.co/auth/v1/token');

    // clearTimeout must have been called (even though it resolves quickly)
    expect(clearTimeoutSpy).toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// authFetchWithTimeout — auth URLs: timeout path
// ---------------------------------------------------------------------------

describe('authFetchWithTimeout — auth URLs (timeout path)', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllTimers();
    jest.clearAllMocks();
  });

  it('aborts the fetch and rejects when the auth timeout fires', async () => {
    // Simulate a hanging /auth/v1/token request — never resolves on its own.
    let injectedSignal: AbortSignal | null = null;
    const mockFetch = jest.fn().mockImplementation((_input: any, init: any) => {
      injectedSignal = init?.signal ?? null;
      return new Promise<Response>((_, reject) => {
        // Reject as an AbortError when the signal fires, matching real fetch behavior.
        init?.signal?.addEventListener('abort', () => {
          const err = new DOMException('The operation was aborted.', 'AbortError');
          reject(err);
        });
      });
    });
    global.fetch = mockFetch;

    const promise = authFetchWithTimeout('https://abcdef.supabase.co/auth/v1/token');
    const rejection = expect(promise).rejects.toMatchObject({ name: 'AbortError' });

    // Advance through both retry attempts.
    await jest.advanceTimersByTimeAsync(AUTH_FETCH_TIMEOUT_MS * 2 + 100);

    await rejection;
    expect(injectedSignal?.aborted).toBe(true);
  });

  function hangingFetch() {
    return jest.fn().mockImplementation((_input: any, init: any) => {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });
  }

  it.each([
    ['otp', 'https://abcdef.supabase.co/auth/v1/otp'],
    ['signup', 'https://abcdef.supabase.co/auth/v1/signup'],
    ['verify', 'https://abcdef.supabase.co/auth/v1/verify'],
    ['password grant', 'https://abcdef.supabase.co/auth/v1/token?grant_type=password'],
  ])('sends a timed-out %s POST only once (it may already have been handled)', async (_name, url) => {
    const mockFetch = hangingFetch();
    global.fetch = mockFetch;

    const promise = authFetchWithTimeout(url, { method: 'POST' });
    const rejection = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(AUTH_FETCH_TIMEOUT_MS * 2 + 100);
    await rejection;

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['refresh grant POST', 'https://abcdef.supabase.co/auth/v1/token?grant_type=refresh_token', 'POST'],
    ['user GET', 'https://abcdef.supabase.co/auth/v1/user', 'GET'],
  ])('retries a timed-out %s once', async (_name, url, method) => {
    const mockFetch = hangingFetch();
    global.fetch = mockFetch;

    const promise = authFetchWithTimeout(url, { method });
    const rejection = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(AUTH_FETCH_TIMEOUT_MS * 2 + 100);
    await rejection;

    expect(mockFetch).toHaveBeenCalledTimes(AUTH_FETCH_MAX_ATTEMPTS);
  });

  it('does NOT abort non-auth requests when the same timer fires', async () => {
    const mockFetch = jest.fn().mockResolvedValue(fakeResponse(200));
    global.fetch = mockFetch;

    const promise = authFetchWithTimeout('https://abcdef.supabase.co/storage/v1/object/photos/a.jpg');
    jest.advanceTimersByTime(AUTH_FETCH_TIMEOUT_MS + 100);

    const result = await promise;
    expect(result.status).toBe(200);

    const passedInit = mockFetch.mock.calls[0][1];
    // Non-auth calls should not have our injected signal
    expect(passedInit).not.toHaveProperty('signal');
  });
});

// ---------------------------------------------------------------------------
// authFetchWithTimeout — caller AbortSignal forwarding
// ---------------------------------------------------------------------------

describe('authFetchWithTimeout — caller AbortSignal forwarding', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllTimers();
    jest.clearAllMocks();
  });

  it('forwards an in-flight caller abort into the request', async () => {
    const callerController = new AbortController();

    let injectedSignal: AbortSignal | null = null;
    const mockFetch = jest.fn().mockImplementation((_input: any, init: any) => {
      injectedSignal = init?.signal ?? null;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });
    global.fetch = mockFetch;

    const promise = authFetchWithTimeout('https://abcdef.supabase.co/auth/v1/token', {
      signal: callerController.signal,
    });

    // Caller aborts before our 8 s timeout fires.
    callerController.abort();
    await Promise.resolve();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(injectedSignal?.aborted).toBe(true);
  });

  it('handles an already-aborted caller signal without starting the fetch successfully', async () => {
    const callerController = new AbortController();
    callerController.abort(); // aborted before the call

    let injectedSignal: AbortSignal | null = null;
    const mockFetch = jest.fn().mockImplementation((_input: any, init: any) => {
      injectedSignal = init?.signal ?? null;
      return new Promise<Response>((_, reject) => {
        // immediately abort since signal is already set
        if (init?.signal?.aborted) {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
          return;
        }
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });
    global.fetch = mockFetch;

    const promise = authFetchWithTimeout('https://abcdef.supabase.co/auth/v1/token', {
      signal: callerController.signal,
    });

    await Promise.resolve();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(injectedSignal?.aborted).toBe(true);
  });

  it('cleans up the caller-signal listener after the fetch resolves', async () => {
    const callerController = new AbortController();
    const removeEventListenerSpy = jest.spyOn(callerController.signal, 'removeEventListener');

    const mockFetch = jest.fn().mockResolvedValue(fakeResponse(200));
    global.fetch = mockFetch;

    await authFetchWithTimeout('https://abcdef.supabase.co/auth/v1/token', {
      signal: callerController.signal,
    });

    expect(removeEventListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    removeEventListenerSpy.mockRestore();
  });

  it('cleans up the caller-signal listener after the fetch rejects', async () => {
    const callerController = new AbortController();
    const removeEventListenerSpy = jest.spyOn(callerController.signal, 'removeEventListener');

    const mockFetch = jest.fn().mockImplementation((_input: any, init: any) => {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    });
    global.fetch = mockFetch;

    const promise = authFetchWithTimeout('https://abcdef.supabase.co/auth/v1/token', {
      signal: callerController.signal,
    });
    const rejection = expect(promise).rejects.toMatchObject({ name: 'AbortError' });

    await jest.advanceTimersByTimeAsync(AUTH_FETCH_TIMEOUT_MS * 2 + 100);

    await rejection;
    expect(removeEventListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    removeEventListenerSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Scenario: queued signInWithPassword proceeds after stalled refresh aborts
// ---------------------------------------------------------------------------
//
// This is the core production regression test. It simulates:
//   1. A /auth/v1/token refresh that hangs indefinitely.
//   2. Our 8 s timeout aborts it.
//   3. A /auth/v1/token signInWithPassword request that arrives while the
//      refresh is in-flight — this should complete normally once the first
//      request is aborted (auth-js would release the lock at that point).
//
// We cannot mock the auth-js lock directly in a unit test, but we can verify
// that authFetchWithTimeout resolves a second concurrent auth request even
// while the first one is still "pending" (the wrapper itself does not block).

describe('authFetchWithTimeout — concurrent requests are independent', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllTimers();
    jest.clearAllMocks();
  });

  it('a fast auth request resolves independently of a hanging one', async () => {
    let resolveSignIn!: (r: Response) => void;

    const mockFetch = jest.fn().mockImplementation((input: any, _init: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      if (url?.includes('grant_type=refresh_token')) {
        // Hanging refresh — never resolves on its own.
        return new Promise<Response>((_, reject) => {
          _init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      }
      // signInWithPassword request — resolves immediately.
      return new Promise<Response>(resolve => {
        resolveSignIn = resolve;
      });
    });
    global.fetch = mockFetch;

    // Start both concurrently.
    const refreshPromise = authFetchWithTimeout(
      'https://abcdef.supabase.co/auth/v1/token?grant_type=refresh_token'
    );
    const signInPromise = authFetchWithTimeout(
      'https://abcdef.supabase.co/auth/v1/token?grant_type=password'
    );

    // Resolve the signIn immediately.
    resolveSignIn(fakeResponse(200));
    const signInResult = await signInPromise;
    expect(signInResult.status).toBe(200);
    const refreshRejection = expect(refreshPromise).rejects.toMatchObject({ name: 'AbortError' });

    // Advance timers to trigger the refresh timeout.
    await jest.advanceTimersByTimeAsync(AUTH_FETCH_TIMEOUT_MS * 2 + 100);

    // The refresh should now reject with AbortError.
    await refreshRejection;
  });
});

// ---------------------------------------------------------------------------
// authFetchWithTimeout — PostgREST reads
// ---------------------------------------------------------------------------

describe('authFetchWithTimeout — PostgREST reads', () => {
  const READ_URL = 'https://abcdef.supabase.co/rest/v1/bounties?select=*';
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  /** A connection that stalls: settles only when it is aborted. */
  const stalledFetch = () =>
    jest.fn(
      (_url: unknown, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          );
        })
    );

  it('ends a stalled read with a network error the read copy understands, and sends it once', async () => {
    const mockFetch = stalledFetch();
    global.fetch = mockFetch as any;

    const result = authFetchWithTimeout(READ_URL).catch((e) => e);
    jest.advanceTimersByTime(READ_FETCH_TIMEOUT_MS + 1);

    const error = await result;
    expect(error.message).toBe('Network request timed out');
    expect(isTransportFailure(error)).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not give up early', async () => {
    global.fetch = stalledFetch() as any;
    const settled = jest.fn();
    void authFetchWithTimeout(READ_URL).then(settled, settled);

    jest.advanceTimersByTime(READ_FETCH_TIMEOUT_MS - 1);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    jest.advanceTimersByTime(2);
  });

  it('stops the clock once the response has started, so a slow body is not cut off', async () => {
    const response = fakeResponse(200);
    global.fetch = jest.fn().mockResolvedValue(response) as any;
    const result = await authFetchWithTimeout(READ_URL);
    jest.advanceTimersByTime(READ_FETCH_TIMEOUT_MS * 2);
    expect(result).toBe(response);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("passes a caller's own cancellation through as a cancellation", async () => {
    global.fetch = stalledFetch() as any;
    const controller = new AbortController();
    const result = authFetchWithTimeout(READ_URL, { signal: controller.signal }).catch((e) => e);
    controller.abort();
    expect((await result).name).toBe('AbortError');
  });

  it.each(['POST', 'PATCH', 'DELETE'])('never gives up on a %s: it may have been done', async (method) => {
    const mockFetch = jest.fn().mockResolvedValue(fakeResponse(200));
    global.fetch = mockFetch;
    const init = { method };
    await authFetchWithTimeout(READ_URL, init);
    expect(mockFetch).toHaveBeenCalledWith(READ_URL, init);
  });
});
