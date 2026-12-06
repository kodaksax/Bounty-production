/**
 * The admin Review Queue client (lib/admin/trustReviewQueueClient.ts): the
 * label each row shows, row mapping, and the three admin RPCs including
 * "Allow cash out" (admin_clear_earnings_hold). Supabase is stubbed.
 */

const mockRpc = jest.fn();
jest.mock('../../lib/supabase', () => ({ supabase: { rpc: (...a: unknown[]) => mockRpc(...a) } }));

import {
  clearEarningsHold,
  describeTrustReviewItem,
  fetchTrustReviewQueue,
  updateTrustReviewItem,
  type TrustReviewItem,
} from '../../lib/admin/trustReviewQueueClient';

const item = (over: Partial<TrustReviewItem>): TrustReviewItem => ({
  id: 'r1',
  kind: 'dispute',
  reasonCode: null,
  status: 'open',
  openedAt: '2026-12-05T00:00:00Z',
  dueAt: null,
  bountyId: null,
  bountyTitle: null,
  bountyStatus: null,
  amount: null,
  isForHonor: false,
  posterId: null,
  posterName: null,
  hunterId: null,
  hunterName: null,
  submissionId: null,
  disputeId: null,
  disputeReason: null,
  autoReleaseEligible: null,
  autoReleaseBlockers: [],
  facts: {},
  resolution: null,
  resolutionSource: null,
  resolvedAt: null,
  notes: null,
  ...over,
});

beforeEach(() => jest.clearAllMocks());

describe('describeTrustReviewItem', () => {
  it('names each earnings-hold reason in plain words', () => {
    expect(
      describeTrustReviewItem(
        item({ kind: 'wallet_earnings_hold', facts: { reasons: ['shared_card', 'poster_account_new', 'unknown_x'] } })
      )
    ).toBe('Earnings held (same card, poster account under 72h, unknown_x)');
    expect(describeTrustReviewItem(item({ kind: 'wallet_earnings_hold', facts: {} }))).toBe('Earnings held');
  });

  it('labels a fraud-decline suspension', () => {
    expect(describeTrustReviewItem(item({ kind: 'payment_velocity', reasonCode: 'fraud_declines' }))).toBe(
      'Suspended: 2+ fraud declines in 24h'
    );
  });

  it('labels a top-up suspension with the count the rule saw (3 on old rows, 5 now)', () => {
    const velocity = (facts: Record<string, unknown>) =>
      describeTrustReviewItem(item({ kind: 'payment_velocity', reasonCode: 'top_up_failures', facts }));
    expect(velocity({ top_up_failures_24h: 5 })).toBe('Suspended: 5 failed top-ups in 24h');
    expect(velocity({ top_up_failures_24h: 3 })).toBe('Suspended: 3 failed top-ups in 24h');
    expect(velocity({})).toBe('Suspended: repeated failed top-ups in 24h');
    expect(velocity({ top_up_failures_24h: 'x' })).toBe('Suspended: repeated failed top-ups in 24h');
  });

  it('labels overdue reviews, legacy ones separately', () => {
    expect(describeTrustReviewItem(item({ kind: 'completion_review_overdue' }))).toBe('Review overdue (72h)');
    expect(describeTrustReviewItem(item({ kind: 'completion_review_overdue', facts: { legacy: true } }))).toBe(
      'Review overdue (before rollout)'
    );
  });

  it('falls back to "Dispute" for an unknown reason', () => {
    expect(describeTrustReviewItem(item({ reasonCode: 'something_new' }))).toBe('Dispute');
    expect(describeTrustReviewItem(item({ reasonCode: 'scope_disagreement' }))).toBe('Dispute: scope');
  });
});

describe('fetchTrustReviewQueue', () => {
  it('asks for open items by default and maps rows', async () => {
    mockRpc.mockResolvedValueOnce({
      data: [
        {
          id: 'r9',
          kind: 'wallet_earnings_hold',
          reason_code: 'linked_pair',
          status: 'open',
          opened_at: '2026-12-05T01:00:00Z',
          amount: '42.50',
          is_for_honor: 0,
          poster_id: 'p',
          hunter_id: 'h',
          auto_release_blockers: 'not-an-array',
          facts: { reasons: ['shared_card'] },
        },
      ],
      error: null,
    });
    const rows = await fetchTrustReviewQueue();
    expect(mockRpc).toHaveBeenCalledWith('admin_trust_review_queue', { p_include_resolved: false });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'r9',
      kind: 'wallet_earnings_hold',
      reasonCode: 'linked_pair',
      amount: 42.5,
      isForHonor: false,
      posterId: 'p',
      hunterId: 'h',
      bountyId: null,
      dueAt: null,
      autoReleaseBlockers: [],
      facts: { reasons: ['shared_card'] },
      resolution: null,
    });
  });

  it('keeps a missing amount as null and a missing facts object as {}', async () => {
    mockRpc.mockResolvedValueOnce({ data: [{ id: 'r2', kind: 'dispute', status: 'open', amount: null, facts: null }], error: null });
    const [row] = await fetchTrustReviewQueue(true);
    expect(mockRpc).toHaveBeenCalledWith('admin_trust_review_queue', { p_include_resolved: true });
    expect(row.amount).toBeNull();
    expect(row.facts).toEqual({});
  });

  it('returns [] for no data and throws the RPC error', async () => {
    mockRpc.mockResolvedValueOnce({ data: null, error: null });
    await expect(fetchTrustReviewQueue()).resolves.toEqual([]);
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'permission denied' } });
    await expect(fetchTrustReviewQueue()).rejects.toThrow('permission denied');
  });
});

describe('clearEarningsHold ("Allow cash out")', () => {
  it('calls admin_clear_earnings_hold and reports how much moved', async () => {
    mockRpc.mockResolvedValueOnce({ data: [{ moved: '12.25' }], error: null });
    await expect(clearEarningsHold('r1', 'checked: siblings')).resolves.toEqual({ moved: 12.25 });
    expect(mockRpc).toHaveBeenCalledWith('admin_clear_earnings_hold', { p_review_id: 'r1', p_note: 'checked: siblings' });
  });

  it('accepts a single-row object and treats no row as 0 moved', async () => {
    mockRpc.mockResolvedValueOnce({ data: { moved: 4 }, error: null });
    await expect(clearEarningsHold('r1')).resolves.toEqual({ moved: 4 });
    expect(mockRpc).toHaveBeenLastCalledWith('admin_clear_earnings_hold', { p_review_id: 'r1', p_note: null });
    mockRpc.mockResolvedValueOnce({ data: [], error: null });
    await expect(clearEarningsHold('r1')).resolves.toEqual({ moved: 0 });
  });

  it('throws when the server refuses', async () => {
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'Admin role required' } });
    await expect(clearEarningsHold('r1')).rejects.toThrow('Admin role required');
  });
});

describe('updateTrustReviewItem', () => {
  it('sends nulls for an omitted resolution and notes', async () => {
    mockRpc.mockResolvedValueOnce({ error: null });
    await updateTrustReviewItem('r1', 'contacted');
    expect(mockRpc).toHaveBeenCalledWith('admin_update_trust_review_item', {
      p_id: 'r1',
      p_status: 'contacted',
      p_resolution: null,
      p_notes: null,
    });
  });

  it('passes a resolution and notes, and throws the RPC error', async () => {
    mockRpc.mockResolvedValueOnce({ error: null });
    await updateTrustReviewItem('r1', 'resolved', 'no_action_needed', 'ok');
    expect(mockRpc).toHaveBeenLastCalledWith('admin_update_trust_review_item', {
      p_id: 'r1',
      p_status: 'resolved',
      p_resolution: 'no_action_needed',
      p_notes: 'ok',
    });
    mockRpc.mockResolvedValueOnce({ error: { message: 'bad status' } });
    await expect(updateTrustReviewItem('r1', 'resolved')).rejects.toThrow('bad status');
  });
});
