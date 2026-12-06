/**
 * HUN-03 / POS-02: a failed read of the job is never "This bounty is gone".
 *
 * bountyService.getById used to resolve null on any error, so a dropped
 * connection published `notFound` (hub: "This bounty is gone"; job page after
 * paying: the same) and the paying poll stopped on it. The hook now reads with
 * throwOnError: a first read that fails sets `error` (the screens' "Try
 * again"), a refetch that fails keeps the last good snapshot, and only a read
 * that worked and found no row is `notFound`.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';

const mockGetById = jest.fn();
const mockGetAll = jest.fn();

jest.mock('lib/services/bounty-service', () => ({
  bountyService: { getById: (...args: unknown[]) => mockGetById(...args) },
}));
jest.mock('lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: (...args: unknown[]) => mockGetAll(...args) },
}));
jest.mock('lib/services/completion-service', () => ({
  completionService: { getSubmission: async () => null, subscribeSubmission: () => () => {} },
}));
jest.mock('lib/services/dispute-service', () => ({ disputeService: { getDisputeByBountyId: async () => null } }));
jest.mock('lib/services/cancellation-service', () => ({
  cancellationService: { getCancellationByBountyId: async () => null },
}));
jest.mock('lib/services/userProfile', () => ({ userProfileService: { getProfile: async () => ({ username: 'Lee' }) } }));
jest.mock('lib/services/monitoring', () => ({ reportError: jest.fn() }));
jest.mock('lib/supabase', () => {
  const channel: any = { on: jest.fn(() => channel), subscribe: jest.fn(() => channel) };
  const query: any = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: null, error: null }) };
  return { supabase: { channel: jest.fn(() => channel), removeChannel: jest.fn(), from: () => query } };
});
jest.mock('../../../hooks/useRequestExpiryPolicy', () => ({ useRequestExpiryPolicy: () => ({ expiryHours: 72 }) }));

import { acceptSnapshot, useBountyLifecycle } from '../../../hooks/useBountyLifecycle';

const POSTER = 'poster-1';
const HUNTER = 'hunter-1';
const openJob = { id: 'b1', status: 'open', poster_id: POSTER, title: 'Garage', amount: 60, accepted_by: null };
const DROPPED = {
  message: 'TypeError: Network request failed',
  details: 'TypeError: Network request failed',
  hint: '',
  code: '',
};

beforeEach(() => {
  mockGetById.mockReset();
  mockGetAll.mockReset();
  mockGetAll.mockResolvedValue([]);
});

describe('useBountyLifecycle read failures', () => {
  it('reads the job with throwOnError', async () => {
    mockGetById.mockResolvedValue(openJob);
    const { result } = renderHook(() => useBountyLifecycle('b1', POSTER));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(mockGetById).toHaveBeenCalledWith('b1', { throwOnError: true });
  });

  it('a first read that fails is an error with a retry, not "not found"', async () => {
    mockGetById.mockRejectedValue(DROPPED);
    const { result } = renderHook(() => useBountyLifecycle('b1', POSTER));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.notFound).toBe(false);
    expect(result.current.error).toBeTruthy();
    expect(result.current.error).not.toMatch(/Network request failed/);
    expect(result.current.bounty).toBeNull();

    // "Try again" recovers.
    mockGetById.mockResolvedValue(openJob);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error).toBeNull();
    expect(result.current.bounty?.id).toBe('b1');
  });

  it('a refetch that fails keeps the job on screen', async () => {
    mockGetById.mockResolvedValue(openJob);
    const { result } = renderHook(() => useBountyLifecycle('b1', POSTER));
    await waitFor(() => expect(result.current.bounty?.id).toBe('b1'));

    mockGetById.mockRejectedValue(DROPPED);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.bounty?.id).toBe('b1');
    expect(result.current.notFound).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('only a read that found no row is "not found"', async () => {
    mockGetById.mockResolvedValue(null);
    const { result } = renderHook(() => useBountyLifecycle('b1', POSTER));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.notFound).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it("a failed lookup of the hunter's own offer keeps them a hunter instead of a visitor", async () => {
    mockGetById.mockResolvedValue(openJob);
    mockGetAll.mockResolvedValue([{ id: 'r1', status: 'pending', bounty_id: 'b1', hunter_id: HUNTER }]);
    const { result } = renderHook(() => useBountyLifecycle('b1', HUNTER));
    await waitFor(() => expect(result.current.role).toBe('hunter'));
    expect(mockGetAll).toHaveBeenCalledWith(expect.objectContaining({ userId: HUNTER, throwOnError: true }));

    mockGetAll.mockRejectedValue(DROPPED);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.role).toBe('hunter');
    expect(result.current.requestStatus).toBe('pending');
  });

  it("a failed offer count doesn't publish \"no one has offered yet\"", async () => {
    mockGetById.mockResolvedValue(openJob);
    mockGetAll.mockResolvedValue([{ id: 'r1' }, { id: 'r2' }]);
    const { result } = renderHook(() => useBountyLifecycle('b1', POSTER));
    await waitFor(() => expect(result.current.applicationCount).toBe(2));

    mockGetAll.mockRejectedValue(DROPPED);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.applicationCount).toBe(2);
  });
});

describe('acceptSnapshot', () => {
  const base = {
    key: 'b1|poster-1',
    error: null as string | null,
    role: 'poster' as const,
    otherParty: { id: null, name: null, avatar: null },
    applicationCount: 0,
    submission: null,
    requestStatus: null,
    requestRejectionSource: null,
    requestId: null,
    requestPosterInteracted: null,
    dispute: null,
    cancellation: null,
  };
  const loaded = { ...base, bounty: openJob as any, notFound: false };

  it('never replaces a loaded job with a bounty-less snapshot that is not a confirmed "not found"', () => {
    const failed = { ...base, bounty: null, notFound: false, error: 'offline' };
    expect(acceptSnapshot(loaded, failed)).toBe(loaded);
  });

  it('does accept a confirmed "not found"', () => {
    const gone = { ...base, bounty: null, notFound: true };
    expect(acceptSnapshot(loaded, gone)).toBe(gone);
  });
});
