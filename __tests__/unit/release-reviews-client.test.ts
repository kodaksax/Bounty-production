// The admin queue's client for held releases. approveRelease moves money, so
// each answer the server can give is pinned to the sentence the admin reads.

const mockRpc = jest.fn();
const mockGetSession = jest.fn();

jest.mock('../../lib/supabase', () => ({
  supabase: {
    rpc: (...args: unknown[]) => mockRpc(...args),
    auth: { getSession: (...args: unknown[]) => mockGetSession(...args) },
  },
}));

import {
  approveRelease,
  fetchReleaseReviews,
  rejectReleaseReview,
  toReleaseReview,
  type ReleaseReview,
} from '../../lib/admin/releaseReviewsClient';
import { FINANCIAL_API_BASE_URL } from '../../lib/config/api';

const ROW = {
  id: 'r1',
  bounty_id: 'b1',
  bounty_title: 'Mount a TV',
  rail: 'v1',
  poster_name: 'pat',
  hunter_name: 'sam',
  gross_amount: '300.00',
  funded_at: '2026-12-09T00:00:00Z',
  requested_at: '2026-12-09T01:00:00Z',
  reasons: ['released_soon_after_funding'],
  radar_risk_level: 'elevated',
  poster_radar: { worst_level: 'highest', blocked: '2' },
  hunter_radar: null,
  poster_account_created_at: '2026-12-01T00:00:00Z',
  hunter_account_created_at: '2026-12-02T00:00:00Z',
  status: 'release_pending',
};

const review = toReleaseReview(ROW);

const answer = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe('toReleaseReview', () => {
  it('names the accounts and reads the amount and Radar summaries', () => {
    expect(review).toMatchObject({
      bountyTitle: 'Mount a TV',
      posterName: '@pat',
      hunterName: '@sam',
      amount: 300,
      posterRadar: { worstLevel: 'highest', blocked: 2 },
      hunterRadar: { worstLevel: 'unknown', blocked: 0 },
      decisionReason: null,
      releasedAt: null,
    });
  });

  it('says what is missing instead of showing a blank', () => {
    expect(toReleaseReview({ id: 'r2', gross_amount: 1 })).toMatchObject({
      bountyTitle: 'Deleted bounty',
      posterName: 'Unknown account',
      hunterName: 'Unknown account',
      radarLevel: 'unknown',
      reasons: [],
    });
  });
});

describe('queue reads and rejects', () => {
  beforeEach(() => jest.clearAllMocks());

  it('lists reviews, and treats no rows as an empty queue', async () => {
    mockRpc.mockResolvedValueOnce({ data: [ROW], error: null });
    await expect(fetchReleaseReviews()).resolves.toEqual([review]);
    mockRpc.mockResolvedValueOnce({ data: null, error: null });
    await expect(fetchReleaseReviews()).resolves.toEqual([]);
    expect(mockRpc).toHaveBeenCalledWith('admin_release_reviews');
  });

  it('throws when the queue cannot be read, so it never looks empty', async () => {
    mockRpc.mockResolvedValue({ data: null, error: { message: 'not an admin' } });
    await expect(fetchReleaseReviews()).rejects.toThrow('not an admin');
  });

  it('sends the reason with a reject and surfaces a refusal', async () => {
    mockRpc.mockResolvedValueOnce({ error: null });
    await rejectReleaseReview('r1', 'Card testing');
    expect(mockRpc).toHaveBeenCalledWith('admin_reject_release_review', {
      p_review_id: 'r1',
      p_reason: 'Card testing',
    });
    mockRpc.mockResolvedValueOnce({ error: { message: 'already decided' } });
    await expect(rejectReleaseReview('r1', 'x')).rejects.toThrow('already decided');
  });
});

describe('approveRelease', () => {
  const originalFetch = global.fetch;
  const mockFetch = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = mockFetch as unknown as typeof fetch;
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'token-abc' } } });
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it.each<[ReleaseReview['rail'], string]>([
    ['v1', 'wallet/release'],
    ['v2', 'bounty-payments/release'],
    ['v3', 'bounty-payments/release'],
  ])('releases a %s review through %s with the review id', async (rail, route) => {
    mockFetch.mockResolvedValue(answer(200, { success: true }));
    await expect(approveRelease({ ...review, rail })).resolves.toBe("Added to the helper's balance.");

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(`${FINANCIAL_API_BASE_URL}/${route}`);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer token-abc');
    expect(JSON.parse(init.body)).toEqual({ bountyId: 'b1', reviewId: 'r1' });
  });

  it.each([
    ['an accepted request', answer(200, {})],
    ['a transfer awaiting Stripe', answer(409, { status: 'release_pending', transferId: 'tr_1' })],
  ])('says Stripe has not confirmed yet for %s', async (_name, response) => {
    mockFetch.mockResolvedValue(response);
    await expect(approveRelease(review)).resolves.toMatch(/Sent to Stripe/);
  });

  it('treats an earlier release as done, not as a failure', async () => {
    mockFetch.mockResolvedValue(answer(409, { code: 'duplicate_transaction', settlementType: 'release' }));
    await expect(approveRelease(review)).resolves.toBe('This payment had already been released.');
  });

  it("throws the server's reason", async () => {
    mockFetch.mockResolvedValue(answer(400, { error: 'Helper has no payout account.' }));
    await expect(approveRelease(review)).rejects.toThrow('Helper has no payout account.');
  });

  it('does not call a held answer with no transfer a success', async () => {
    mockFetch.mockResolvedValue(answer(409, { status: 'release_pending' }));
    await expect(approveRelease(review)).rejects.toThrow('The release failed (409).');
  });

  it('names the status when the body cannot be read', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error('not json');
      },
    });
    await expect(approveRelease(review)).rejects.toThrow('The release failed (502).');
  });

  it('does not claim a result when the request never answers', async () => {
    mockFetch.mockRejectedValue(new Error('network'));
    await expect(approveRelease(review)).rejects.toThrow("We couldn't confirm the result");
  });

  it('sends nothing without a session', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } });
    await expect(approveRelease(review)).rejects.toThrow('Your session has expired');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
