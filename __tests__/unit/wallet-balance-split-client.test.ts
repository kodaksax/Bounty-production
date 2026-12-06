/**
 * The app side of two wallet balances (lib/services/wallet-balance-split.ts):
 * reading the withdrawable balance after a wallet change, POST
 * /wallet/refund-to-card and what the person is told afterwards. Supabase,
 * the network and analytics are stubbed; the module under test is real.
 */

const mockGetSession = jest.fn();
const mockMaybeSingle = jest.fn();
const mockEq = jest.fn(() => ({ maybeSingle: mockMaybeSingle }));
const mockSelect = jest.fn(() => ({ eq: mockEq }));
const mockFrom = jest.fn((_table: string) => ({ select: mockSelect }));
jest.mock('../../lib/supabase', () => ({
  supabase: {
    auth: { getSession: () => mockGetSession() },
    from: (t: string) => mockFrom(t),
  },
}));

const mockFetch = jest.fn();
jest.mock('../../lib/utils/fetch-with-timeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => mockFetch(...args),
}));
jest.mock('../../lib/config/api', () => ({ FINANCIAL_API_BASE_URL: 'https://api.test/functions/v1' }));

const mockTrack = jest.fn((..._args: unknown[]) => Promise.resolve());
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...args: unknown[]) => mockTrack(...args) },
}));

import {
  RefundToCardError,
  cashOutExplanation,
  describeRefundToCard,
  parseBalanceSplit,
  readWithdrawableBalanceAfter,
  refundUnspentToCard,
  withdrawableAfterProps,
} from '../../lib/services/wallet-balance-split';

const USER = '11111111-1111-1111-1111-111111111111';
const signedIn = () =>
  mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok', user: { id: USER } } } });
const signedOut = () => mockGetSession.mockResolvedValue({ data: { session: null } });
const response = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: () => (body === undefined ? Promise.reject(new Error('no body')) : Promise.resolve(body)),
});
const events = () => mockTrack.mock.calls.map((c) => [c[0], c[1]] as [string, Record<string, unknown>]);
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  jest.clearAllMocks();
  mockMaybeSingle.mockResolvedValue({ data: { withdrawable_balance: '12.5' }, error: null });
});

describe('readWithdrawableBalanceAfter', () => {
  it("reads the signed-in user's withdrawable balance from their profile", async () => {
    signedIn();
    await expect(readWithdrawableBalanceAfter()).resolves.toBe(12.5);
    expect(mockFrom).toHaveBeenCalledWith('profiles');
    expect(mockSelect).toHaveBeenCalledWith('withdrawable_balance');
    expect(mockEq).toHaveBeenCalledWith('id', USER);
  });

  it('is null when nobody is signed in, without querying', async () => {
    signedOut();
    await expect(readWithdrawableBalanceAfter()).resolves.toBeNull();
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('is null when the read fails or finds no row', async () => {
    signedIn();
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    await expect(readWithdrawableBalanceAfter()).resolves.toBeNull();
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });
    await expect(readWithdrawableBalanceAfter()).resolves.toBeNull();
  });

  it('is null when the column is not a number (an older server)', async () => {
    signedIn();
    mockMaybeSingle.mockResolvedValueOnce({ data: { withdrawable_balance: 'n/a' }, error: null });
    await expect(readWithdrawableBalanceAfter()).resolves.toBeNull();
  });

  it('gives up with null after the timeout instead of holding the event', async () => {
    signedIn();
    mockMaybeSingle.mockReturnValueOnce(new Promise(() => {}));
    await expect(readWithdrawableBalanceAfter(5)).resolves.toBeNull();
  });

  it('never throws', async () => {
    mockGetSession.mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    await expect(readWithdrawableBalanceAfter()).resolves.toBeNull();
  });

  it('withdrawableAfterProps spreads it as withdrawable_balance_after', async () => {
    signedIn();
    await expect(withdrawableAfterProps()).resolves.toEqual({ withdrawable_balance_after: 12.5 });
  });
});

describe('refundUnspentToCard', () => {
  it('needs a session and sends nothing without one', async () => {
    signedOut();
    const err = await refundUnspentToCard(5).catch((e) => e);
    expect(err).toBeInstanceOf(RefundToCardError);
    expect(err.code).toBe('authentication_required');
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('posts the amount once, never retried, and returns the parsed outcome', async () => {
    signedIn();
    mockFetch.mockResolvedValueOnce(
      response(200, {
        refundedAmount: 15,
        pendingAmount: '5.005',
        failedAmount: 0,
        supportAmount: 3,
        newBalance: 7,
        withdrawableBalance: 4,
      })
    );

    const r = await refundUnspentToCard(23);

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('https://api.test/functions/v1/wallet/refund-to-card');
    expect(opts.method).toBe('POST');
    expect(opts.retries).toBe(0);
    expect(opts.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(opts.body)).toEqual({ amount: 23 });
    expect(r).toEqual({
      refundedAmount: 15,
      pendingAmount: 5.01,
      failedAmount: 0,
      supportAmount: 3,
      newBalance: 7,
      withdrawableBalance: 4,
    });

    await flush();
    expect(events()).toEqual([
      ['payment_initiated', { flow: 'wallet_refund_to_card', amount: 23, currency: 'usd' }],
      [
        'payment_completed',
        {
          flow: 'wallet_refund_to_card',
          amount: 20.01,
          failed_amount: 0,
          support_amount: 3,
          currency: 'usd',
          withdrawable_balance_after: 4,
        },
      ],
    ]);
  });

  it('omitting the amount asks for all unspent added money', async () => {
    signedIn();
    mockFetch.mockResolvedValueOnce(response(200, { refundedAmount: 9 }));
    const r = await refundUnspentToCard();
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({});
    expect(r.newBalance).toBeNull();
    expect(r.withdrawableBalance).toBeNull();
    expect(events()[0]).toEqual(['payment_initiated', { flow: 'wallet_refund_to_card', currency: 'usd' }]);
  });

  it('nothing sent to the card is reported as a failure, not a completion', async () => {
    signedIn();
    mockFetch.mockResolvedValueOnce(response(200, { refundedAmount: 0, pendingAmount: 0, failedAmount: 10 }));
    const r = await refundUnspentToCard(10);
    expect(r.failedAmount).toBe(10);
    await flush();
    const names = events().map(([n]) => n);
    expect(names).not.toContain('payment_completed');
    expect(events()[1]).toEqual([
      'payment_failed',
      expect.objectContaining({
        flow: 'wallet_refund_to_card',
        stage: 'refund_to_card',
        error_code: 'nothing_refunded',
        failed_amount: 10,
      }),
    ]);
  });

  it("a refusal throws the server's message and code and records payment_failed", async () => {
    signedIn();
    mockFetch.mockResolvedValueOnce(
      response(400, { error: 'That is more than the unspent money you added.', code: 'refund_exceeds_unspent' })
    );
    const err = await refundUnspentToCard(500).catch((e) => e);
    expect(err).toBeInstanceOf(RefundToCardError);
    expect(err.message).toBe('That is more than the unspent money you added.');
    expect(err.code).toBe('refund_exceeds_unspent');
    await flush();
    expect(events()[1]).toEqual([
      'payment_failed',
      {
        flow: 'wallet_refund_to_card',
        stage: 'refund_to_card',
        error_code: 'refund_exceeds_unspent',
        withdrawable_balance_after: 12.5,
      },
    ]);
  });

  it('a refusal without a readable body falls back to the HTTP status', async () => {
    signedIn();
    mockFetch.mockResolvedValueOnce(response(503, undefined));
    const err = await refundUnspentToCard(5).catch((e) => e);
    expect(err.code).toBe('http_503');
    expect(err.message).toBe('Could not return the money to your card. Please try again.');
  });

  it('a network failure is a network_error, and is not retried', async () => {
    signedIn();
    mockFetch.mockRejectedValueOnce(new TypeError('Network request failed'));
    const err = await refundUnspentToCard(5).catch((e) => e);
    expect(err).toBeInstanceOf(RefundToCardError);
    expect(err.code).toBe('network_error');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await flush();
    expect(events()[1][1]).toMatchObject({ flow: 'wallet_refund_to_card', error_code: 'network_error' });
  });

  it('an analytics failure never breaks the refund', async () => {
    signedIn();
    mockTrack.mockImplementation(() => Promise.reject(new Error('analytics down')));
    mockFetch.mockResolvedValueOnce(response(200, { refundedAmount: 2 }));
    await expect(refundUnspentToCard(2)).resolves.toMatchObject({ refundedAmount: 2 });
    mockTrack.mockImplementation(() => Promise.resolve());
  });
});

describe('describeRefundToCard', () => {
  const base = { refundedAmount: 0, pendingAmount: 0, failedAmount: 0, supportAmount: 0, newBalance: null, withdrawableBalance: null };

  it('sums completed and pending refunds into one "on its way" line', () => {
    expect(describeRefundToCard({ ...base, refundedAmount: 10, pendingAmount: 2.5 })).toBe(
      '$12.50 is on its way back to your card. Card refunds usually show up in 5–10 business days.'
    );
  });

  it('says what stayed in the wallet and what support will send', () => {
    const text = describeRefundToCard({ ...base, refundedAmount: 5, failedAmount: 3, supportAmount: 7 });
    expect(text).toContain('$5.00 is on its way back to your card.');
    expect(text).toContain("$3.00 couldn't be sent to your card and is still in your wallet.");
    expect(text).toContain('$7.00 came from older payments, so our support team will send it back.');
  });

  it('says so when nothing moved', () => {
    expect(describeRefundToCard(base)).toBe('Nothing was returned.');
  });
});

describe('cashOutExplanation and parseBalanceSplit', () => {
  it('explains only the part that cannot be cashed out', () => {
    expect(cashOutExplanation(30, 30)).toBeNull();
    expect(cashOutExplanation(30, 12.5)).toMatch(/^\$17\.50 of your wallet can't be cashed out/);
  });

  it('never names a fraud rule', () => {
    expect(cashOutExplanation(30, 0)).not.toMatch(/fraud|linked|same card|device|IP|suspend/i);
  });

  it('treats an older server (no split) as nothing withdrawable, and cash-out defaults to withdrawable', () => {
    expect(parseBalanceSplit({ balance: 20 })).toEqual({ withdrawableBalance: 0, cashOutAvailable: 0, refundableToCard: 0 });
    expect(parseBalanceSplit({ withdrawableBalance: '8.5' })).toEqual({
      withdrawableBalance: 8.5,
      cashOutAvailable: 8.5,
      refundableToCard: 0,
    });
    expect(parseBalanceSplit(null)).toEqual({ withdrawableBalance: 0, cashOutAvailable: 0, refundableToCard: 0 });
    expect(parseBalanceSplit({ withdrawableBalance: -4, cashOutAvailable: 'x', refundableToCard: 3 })).toEqual({
      withdrawableBalance: 0,
      cashOutAvailable: 0,
      refundableToCard: 3,
    });
  });
});
