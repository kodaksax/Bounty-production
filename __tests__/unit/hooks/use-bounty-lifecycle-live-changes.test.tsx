/** #1152: the job page is told when the job's row or an offer on it changes. */
import { act, renderHook } from '@testing-library/react-native';

let mockWatch: any = null;
jest.mock('../../../hooks/useRealtimeRefresh', () => ({
  useRealtimeRefresh: (options: any) => {
    mockWatch = options;
  },
}));
jest.mock('../../../hooks/useRequestExpiryPolicy', () => ({ useRequestExpiryPolicy: () => ({ expiryHours: 72 }) }));
jest.mock('../../../lib/supabase', () => ({ supabase: { channel: jest.fn(), removeChannel: jest.fn() } }));
const mockGetById = jest.fn();
jest.mock('../../../lib/services/bounty-service', () => ({ bountyService: { getById: () => mockGetById() } }));
jest.mock('../../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: async () => [{ id: 'r1' }] },
}));
jest.mock('../../../lib/services/completion-service', () => ({
  completionService: { getSubmission: async () => null, subscribeSubmission: () => () => {} },
}));
jest.mock('../../../lib/services/dispute-service', () => ({ disputeService: { getDisputeByBountyId: async () => null } }));
jest.mock('../../../lib/services/cancellation-service', () => ({
  cancellationService: { getCancellationByBountyId: async () => null },
}));
jest.mock('../../../lib/services/userProfile', () => ({ userProfileService: { getProfile: async () => null } }));

import { useBountyLifecycle } from '../../../hooks/useBountyLifecycle';

it('counts each live change and re-reads the job; its own first read is not one', async () => {
  mockGetById.mockResolvedValue({ id: 'b1', status: 'open', poster_id: 'poster-1', title: 'Garage', amount: 60 });
  const { result } = renderHook(() => useBountyLifecycle('b1', 'poster-1'));
  await act(async () => {});
  expect(result.current.liveChanges).toBe(0);
  expect(mockWatch.watch.map((w: any) => w.table)).toContain('bounty_requests');
  mockGetById.mockClear();
  await act(async () => mockWatch.onChange());
  expect(result.current.liveChanges).toBe(1);
  expect(mockGetById).toHaveBeenCalledTimes(1);
});
