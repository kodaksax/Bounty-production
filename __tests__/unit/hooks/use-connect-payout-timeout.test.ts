/**
 * useConnectPayout timeouts and copy (PAY-13, PAY-15).
 *  - A payout request that never answers ends after a deadline as
 *    "unknown_payout_state" (shown as "Verifying your withdrawal"), with the
 *    idempotency key kept, instead of "processing" forever.
 *  - A failure response without the server's code shows plain copy, not
 *    whatever text came back.
 */
import { act, renderHook } from '@testing-library/react-native';

jest.mock('../../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { access_token: 'test-token' } }),
}));
jest.mock('../../../lib/config/api', () => ({ API_BASE_URL: 'https://api.example.com' }));
jest.mock('../../../lib/config', () => ({ config: { supabase: { anonKey: 'test-anon-key' } } }));
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../../lib/utils/error-logger', () => ({ logger: { critical: jest.fn() } }));

import { useConnectPayout } from '../../../hooks/use-connect-payout';

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
});

test('a request that never answers ends as "verifying" and keeps its key', async () => {
  jest.useFakeTimers();
  // Never resolves on its own; rejects like fetch does when its signal aborts.
  global.fetch = jest.fn(
    (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        );
      })
  ) as unknown as typeof fetch;
  const { result } = renderHook(() => useConnectPayout());

  let pending!: Promise<unknown>;
  act(() => {
    pending = result.current.withdraw({ amountCents: 1250, method: 'standard' });
  });
  expect(result.current.phase).toBe('processing');

  await act(async () => {
    await jest.advanceTimersByTimeAsync(31_000);
    await pending;
  });

  expect(result.current.phase).toBe('failed');
  expect(result.current.error).toMatchObject({ code: 'unknown_payout_state', retryable: true });

  // The retry reuses the key, so the server can replay instead of paying twice.
  (global.fetch as jest.Mock).mockResolvedValue({ ok: false, json: () => Promise.resolve({}) });
  const firstKey = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body).idempotencyKey;
  await act(async () => {
    await result.current.withdraw({ amountCents: 1250, method: 'standard' });
  });
  const retryKey = JSON.parse((global.fetch as jest.Mock).mock.calls[1][1].body).idempotencyKey;
  expect(retryKey).toBe(firstKey);
});

test('an uncoded failure body is not shown to the user', async () => {
  global.fetch = jest.fn().mockResolvedValue({
    ok: false,
    json: () => Promise.resolve({ error: 'StripeInvalidRequestError: No such destination: ba_123' }),
  }) as unknown as typeof fetch;
  const { result } = renderHook(() => useConnectPayout());

  await act(async () => {
    await result.current.withdraw({ amountCents: 1250, method: 'standard' });
  });

  expect(result.current.error?.message).toBe('We could not complete your withdrawal. Please try again.');
});

test("the server's coded answer is still shown", async () => {
  global.fetch = jest.fn().mockResolvedValue({
    ok: false,
    json: () => Promise.resolve({ code: 'insufficient_balance', error: 'That is more than you have available.' }),
  }) as unknown as typeof fetch;
  const { result } = renderHook(() => useConnectPayout());

  await act(async () => {
    await result.current.withdraw({ amountCents: 1250, method: 'standard' });
  });

  expect(result.current.error?.message).toBe('That is more than you have available.');
});
