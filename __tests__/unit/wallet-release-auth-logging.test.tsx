// WalletProvider.releaseFunds — a release the server refuses for auth.
//
// A v1 (wallet-escrow) release POSTs /wallet/release. When that answers
// 401/403 the poster sees "Payment not confirmed", and the reason used to be
// invisible: releaseFunds swallowed it and only returned false. These tests
// pin the diagnostics added while chasing a staging-token → production-
// function mismatch:
//
//   * a 401/403 is logged to client_logs with the URL it went to, the auth
//     project's URL and the server's code, so a project mismatch is visible;
//   * the thrown reason is logged too ("releaseFunds threw");
//   * the call still fails safely (returns false) and moves no local money.

import { act, renderHook, waitFor } from '@testing-library/react-native';
import React from 'react';

const mockFetchWithTimeout = jest.fn();
const mockGetSecureJSON = jest.fn();
const mockSetSecureJSON = jest.fn().mockResolvedValue(undefined);
const mockGetSession = jest.fn();
const mockGetById = jest.fn();
const mockLogClientError = jest.fn();

jest.mock('lib/utils/fetch-with-timeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => mockFetchWithTimeout(...args),
}));
jest.mock('lib/utils/secure-storage', () => ({
  SecureKeys: {
    WALLET_BALANCE: 'wallet_balance',
    WALLET_TRANSACTIONS: 'wallet_transactions',
    WALLET_LAST_DEPOSIT_TS: 'wallet_last_deposit_ts',
  },
  getSecureJSON: (...args: unknown[]) => mockGetSecureJSON(...args),
  setSecureJSON: (...args: unknown[]) => mockSetSecureJSON(...args),
  migrateSecureStorageKeys: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    auth: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
    },
    channel: jest.fn(() => {
      const ch: Record<string, unknown> = {};
      ch.on = jest.fn(() => ch);
      ch.subscribe = jest.fn(() => ch);
      return ch;
    }),
    removeChannel: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('lib/services/bounty-service', () => ({
  bountyService: { getById: (...args: unknown[]) => mockGetById(...args) },
}));
jest.mock('lib/services/bounty-payments-service', () => ({
  bountyPaymentsService: { releaseBountyPayment: jest.fn() },
}));
jest.mock('lib/services/payment-service', () => ({ paymentService: { releaseEscrow: jest.fn() } }));
jest.mock('lib/services/monitoring', () => ({
  logClientError: (...args: unknown[]) => mockLogClientError(...args),
  logClientInfo: jest.fn(),
}));

import { FINANCIAL_API_BASE_URL } from '../../lib/config/api';
import { config } from '../../lib/config';
import { bountyPaymentsService } from '../../lib/services/bounty-payments-service';
import { useWallet, WalletProvider } from '../../lib/wallet-context';

const jsonResponse = (body: unknown, init: { ok?: boolean; status?: number } = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  headers: { get: () => null },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const renderWallet = async () => {
  const wrapper = ({ children }: { children: React.ReactNode }) => <WalletProvider>{children}</WalletProvider>;
  const hook = renderHook(() => useWallet(), { wrapper });
  await waitFor(() => expect(mockGetSecureJSON).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
  return hook;
};

const releaseCalls = () => mockFetchWithTimeout.mock.calls.filter(([url]) => String(url).includes('/wallet/release'));

describe('WalletProvider.releaseFunds auth rejection', () => {
  const errBody = { error: 'Authentication required. Please sign in to continue.', code: 'authentication_required' };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockSetSecureJSON.mockResolvedValue(undefined);
    mockGetSecureJSON.mockImplementation(async (key: string) => (key === 'wallet_balance' ? 100 : key === 'wallet_transactions' ? [] : null));
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'token-abc', user: { id: 'poster-1' } } } });
    mockGetById.mockResolvedValue({ id: 'b-1', amount: 40, payment_architecture_version: 1 });
  });

  afterEach(() => {
    (console.error as jest.Mock).mockRestore?.();
  });

  it.each([401, 403])('logs where a %s release went and fails safely', async (status) => {
    mockFetchWithTimeout.mockImplementation(async (url: string) => {
      if (String(url).includes('/wallet/release')) return jsonResponse(errBody, { ok: false, status });
      return jsonResponse({ balance: 100, transactions: [] });
    });
    const { result } = await renderWallet();

    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.releaseFunds('b-1', 'hunter-1', 'Mount a TV');
    });

    expect(ok).toBe(false);
    expect(releaseCalls()).toHaveLength(1);
    expect(String(releaseCalls()[0][0])).toBe(`${FINANCIAL_API_BASE_URL}/wallet/release`);

    expect(mockLogClientError).toHaveBeenCalledWith(
      'wallet_release auth rejected',
      expect.objectContaining({
        bountyId: 'b-1',
        status,
        url: `${FINANCIAL_API_BASE_URL}/wallet/release`,
        authUrl: config.supabase.url,
        code: 'authentication_required',
      })
    );
    expect(mockLogClientError).toHaveBeenCalledWith(
      'releaseFunds threw',
      expect.objectContaining({
        bountyId: 'b-1',
        hunterId: 'hunter-1',
        error: expect.stringContaining('Authorization error releasing funds'),
      })
    );
    // No local release was recorded.
    expect(result.current.transactions.some((tx) => tx.type === 'release')).toBe(false);
  });

  it('logs nothing on a successful release', async () => {
    mockFetchWithTimeout.mockImplementation(async (url: string) => {
      if (String(url).includes('/wallet/release')) return jsonResponse({ releaseAmount: 36.8, platformFee: 3.2 });
      return jsonResponse({ balance: 100, transactions: [] });
    });
    const { result } = await renderWallet();

    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.releaseFunds('b-1', 'hunter-1', 'Mount a TV');
    });

    expect(ok).toBe(true);
    expect(mockLogClientError).not.toHaveBeenCalledWith('wallet_release auth rejected', expect.anything());
    expect(mockLogClientError).not.toHaveBeenCalledWith('releaseFunds threw', expect.anything());
  });
});

describe('WalletProvider.releaseFunds held for review', () => {
  const held = { error: 'Our team is checking this payment.', code: 'release_under_review' };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockSetSecureJSON.mockResolvedValue(undefined);
    mockGetSecureJSON.mockImplementation(async (key: string) => (key === 'wallet_balance' ? 100 : key === 'wallet_transactions' ? [] : null));
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'token-abc', user: { id: 'poster-1' } } } });
    mockFetchWithTimeout.mockImplementation(async (url: string) => {
      if (String(url).includes('/wallet/release')) return jsonResponse(held, { ok: false, status: 409 });
      return jsonResponse({ balance: 100, transactions: [] });
    });
  });

  afterEach(() => {
    (console.error as jest.Mock).mockRestore?.();
  });

  // `false` would read as "failed"; the screens need the server's sentence.
  it.each([1, 2])('throws the server sentence for a v%s release, not a failure', async (version) => {
    mockGetById.mockResolvedValue({ id: 'b-1', amount: 40, payment_architecture_version: version });
    (bountyPaymentsService.releaseBountyPayment as jest.Mock).mockRejectedValue(
      Object.assign(new Error(held.error), { code: held.code })
    );
    const { result } = await renderWallet();

    let thrown: unknown;
    await act(async () => {
      await result.current.releaseFunds('b-1', 'hunter-1', 'Mount a TV').catch((e: unknown) => {
        thrown = e;
      });
    });

    expect(thrown).toMatchObject({ name: 'ReleaseUnderReviewError', message: held.error });
    expect(mockLogClientError).not.toHaveBeenCalledWith('releaseFunds threw', expect.anything());
    expect(result.current.transactions.some((tx) => tx.type === 'release')).toBe(false);
  });

  it('still returns false for any other v2 refusal', async () => {
    mockGetById.mockResolvedValue({ id: 'b-1', amount: 40, payment_architecture_version: 2 });
    (bountyPaymentsService.releaseBountyPayment as jest.Mock).mockRejectedValue(
      Object.assign(new Error('nope'), { code: 'something_else' })
    );
    const { result } = await renderWallet();

    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.releaseFunds('b-1', 'hunter-1', 'Mount a TV');
    });

    expect(ok).toBe(false);
  });
});
