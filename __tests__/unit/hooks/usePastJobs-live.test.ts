/**
 * #1154: Profile › Past jobs loaded once. It now watches the jobs you posted,
 * your offers and the bounties behind them, and re-reads quietly: `loading`
 * stays false, and a failed re-read keeps the rows.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';

const mockGetByUserId = jest.fn();
const mockGetAllWithDetails = jest.fn();
let mockLive: { topic: string; watch: { table: string; filter: string }[]; onChange: () => void; enabled?: boolean };

jest.mock('../../../hooks/useRealtimeRefresh', () => ({
  ...jest.requireActual('../../../hooks/useRealtimeRefresh'),
  useRealtimeRefresh: (args: any) => {
    mockLive = args;
  },
}));
jest.mock('../../../lib/services/bounty-service', () => ({
  bountyService: { getByUserId: (...a: unknown[]) => mockGetByUserId(...a) },
}));
jest.mock('../../../lib/services/bounty-request-service', () => ({
  bountyRequestService: {
    getAllWithDetails: (...a: unknown[]) => mockGetAllWithDetails(...a),
    getAllWithDetailsBatch: jest.fn().mockResolvedValue([]),
  },
}));
jest.mock('../../../lib/services/ratings', () => ({
  ratingsService: {
    getAggregatedStats: jest.fn().mockResolvedValue(null),
    getByUserId: jest.fn().mockResolvedValue([]),
  },
}));
jest.mock('../../../lib/services/bounty-payments-service', () => ({
  getBountyPaymentSettlementStates: jest.fn().mockResolvedValue(new Map()),
}));
jest.mock('../../../lib/wallet-context', () => ({ useWallet: () => ({ transactions: [] }) }));

import { usePastJobs } from '../../../hooks/usePastJobs';

const posted = (id: string, status = 'completed') => ({
  id,
  title: `Job ${id}`,
  status,
  poster_id: 'me',
  user_id: 'me',
  amount: 40,
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-02T10:00:00Z',
});

const offer = (bountyId: string) => ({
  id: `r-${bountyId}`,
  bounty_id: bountyId,
  hunter_id: 'me',
  status: 'accepted',
  bounty: { ...posted(bountyId), poster_id: 'someone', user_id: 'someone', accepted_by: 'me' },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockGetByUserId.mockResolvedValue([posted('p1')]);
  mockGetAllWithDetails.mockResolvedValue([offer('w1')]);
});

describe('usePastJobs stays live (#1154)', () => {
  it('watches jobs posted, offers made and the bounties behind them', async () => {
    const { result } = renderHook(() => usePastJobs('me'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mockLive.enabled).toBe(true);
    expect(mockLive.watch).toEqual([
      { table: 'bounties', filter: 'poster_id=eq.me' },
      { table: 'bounty_requests', filter: 'hunter_id=eq.me' },
      { table: 'bounties', filter: 'id=in.(w1)' },
    ]);
  });

  it('re-reads quietly when something changes', async () => {
    const { result } = renderHook(() => usePastJobs('me'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const postedBefore = result.current.posted.length;

    let finish!: (rows: unknown[]) => void;
    mockGetByUserId.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    act(() => mockLive.onChange());
    expect(result.current.loading).toBe(false);

    await act(async () => finish([posted('p2'), posted('p1')]));
    await waitFor(() => expect(result.current.posted.length).toBe(postedBefore + 1));
    expect(result.current.loading).toBe(false);
  });

  it('keeps the rows when a quiet re-read fails', async () => {
    const { result } = renderHook(() => usePastJobs('me'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const postedBefore = result.current.posted.length;
    expect(postedBefore).toBeGreaterThan(0);

    mockGetByUserId.mockRejectedValueOnce(new Error('offline'));
    await act(async () => mockLive.onChange());
    expect(result.current.failed).toBe(false);
    expect(result.current.posted.length).toBe(postedBefore);
  });

  it('reload() still shows loading and reports a failure', async () => {
    const { result } = renderHook(() => usePastJobs('me'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    mockGetByUserId.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.failed).toBe(true);
  });
});
