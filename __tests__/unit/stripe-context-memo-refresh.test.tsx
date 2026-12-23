/**
 * #1232: the StripeContext value was a new object on every render, so every
 * consumer re-rendered with it, and payment methods reloaded one second after
 * every access-token change, including the hourly refresh for the same person.
 *
 * Now the value is memoized, a refreshed token for someone whose methods
 * already loaded does not load them again, and a token after a failed load
 * still retries (the 401 handling depends on that).
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import React from 'react';

jest.mock('../../lib/supabase', () => ({
  supabase: { auth: { getSession: jest.fn() }, functions: { invoke: jest.fn() }, from: jest.fn() },
  isSupabaseConfigured: true,
}));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn(), incrementUserProperty: jest.fn() },
}));
jest.mock('../../lib/utils/error-logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockList = jest.fn();
jest.mock('../../lib/services/stripe-service', () => {
  const actual = jest.requireActual('../../lib/services/stripe-service');
  return {
    ...actual,
    stripeService: {
      initialize: jest.fn().mockResolvedValue(undefined),
      listPaymentMethods: (...a: unknown[]) => mockList(...a),
    },
  };
});

/** A JWT the provider will accept: it only reads `exp`. */
function token(tag: string): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, tag }))
    .toString('base64')
    .replace(/=+$/, '');
  return `h.${payload}.sig`;
}

let mockSession: { access_token: string; user: { id: string } } | null = null;
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({
    session: mockSession,
    isLoading: false,
    isAuthStale: false,
    attemptRefresh: jest.fn(),
  }),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { StripeProvider, useStripe } = require('../../lib/stripe-context');

const wrapper = ({ children }: { children: React.ReactNode }) => <StripeProvider>{children}</StripeProvider>;

/** Past the provider's one-second reload debounce. */
const pastDebounce = () => act(() => new Promise<void>((r) => setTimeout(r, 1200)));

beforeEach(() => {
  jest.clearAllMocks();
  mockList.mockResolvedValue([{ id: 'pm_1' }]);
  mockSession = { access_token: token('a1'), user: { id: 'u1' } };
});

test('the context value keeps its identity when nothing in it changed', async () => {
  const { result, rerender } = renderHook(() => useStripe(), { wrapper });
  await waitFor(() => expect(result.current.isInitialized).toBe(true));
  await waitFor(() => expect(result.current.paymentMethods).toHaveLength(1), { timeout: 3000 });
  const before = result.current;
  rerender({});
  expect(result.current).toBe(before);
  expect(result.current.processPaymentSecure).toBe(before.processPaymentSecure);
});

test("a refreshed token for the same person does not reload their payment methods", async () => {
  const { result, rerender } = renderHook(() => useStripe(), { wrapper });
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1), { timeout: 3000 });
  await waitFor(() => expect(result.current.paymentMethods).toHaveLength(1));

  mockSession = { access_token: token('a2'), user: { id: 'u1' } };
  rerender({});
  await pastDebounce();
  expect(mockList).toHaveBeenCalledTimes(1);
});

test('someone else signing in loads their payment methods', async () => {
  const { rerender } = renderHook(() => useStripe(), { wrapper });
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1), { timeout: 3000 });

  mockSession = null; // signed out
  rerender({});
  mockSession = { access_token: token('b1'), user: { id: 'u2' } };
  rerender({});
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2), { timeout: 3000 });
  expect(mockList.mock.calls[1][0]).toBe(mockSession!.access_token);
});

test('the same person signing in again loads again', async () => {
  const { rerender } = renderHook(() => useStripe(), { wrapper });
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1), { timeout: 3000 });

  mockSession = null;
  rerender({});
  mockSession = { access_token: token('a3'), user: { id: 'u1' } };
  rerender({});
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2), { timeout: 3000 });
});

test('after a failed load, the next token still retries', async () => {
  mockList.mockRejectedValueOnce(Object.assign(new Error('Invalid JWT (401)'), { code: '401' }));
  const { rerender } = renderHook(() => useStripe(), { wrapper });
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1), { timeout: 3000 });

  mockSession = { access_token: token('a4'), user: { id: 'u1' } };
  rerender({});
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2), { timeout: 3000 });
});
