/**
 * The helper's waiting / paid step (H.9 / H.10) after a failed load
 * (HUN-03): "We couldn't load this job" with a Try again that re-reads both
 * the screen's own data and the shared lifecycle. Never "Data not found" or
 * "Bounty not found".
 */
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

const mockGetById = jest.fn();
const mockGetAll = jest.fn();
const mockReplace = jest.fn();
const mockRefresh = jest.fn();
let mockLifecycle: Record<string, unknown> = {};

jest.mock('expo-router', () => ({
  useFocusEffect: jest.fn(),
  useLocalSearchParams: () => ({ bountyId: 'b1' }),
  useRouter: () => ({ replace: mockReplace, push: jest.fn() }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../hooks/useSafeBack', () => ({ useSafeBack: () => jest.fn(), FEED_FALLBACK: '/' }));
jest.mock('../../lib/utils/data-utils', () => ({ getCurrentUserId: () => 'hunter' }));
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: { getById: (...args: unknown[]) => mockGetById(...args), update: jest.fn() },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: (...args: unknown[]) => mockGetAll(...args) },
}));
jest.mock('../../lib/services/completion-service', () => ({
  completionService: { getSubmission: jest.fn(async () => null) },
}));
jest.mock('../../hooks/useBountyLifecycle', () => ({ useBountyLifecycle: () => mockLifecycle }));
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: { user: { id: 'hunter' } } }) }));
jest.mock('../../hooks/usePayingSlow', () => ({ usePayingSlow: () => false }));
jest.mock('../../lib/my-jobs/side-labels-store', () => ({ useWorksBothSides: () => false }));
jest.mock('../../lib/services/focus-analytics', () => ({ trackWorkspacePrimaryTapped: jest.fn() }));
jest.mock('../../components/rate-counterparty-card', () => {
  const { Text } = require('react-native');
  return { RateCounterpartyCard: () => <Text>rate the poster</Text> };
});
jest.mock('../../components/wallet/payout-setup-card', () => ({ HelperPayoutSetup: () => null }));
jest.mock('../../components/ui/skeleton-loaders', () => ({ HunterDashboardSkeleton: () => null }));
jest.mock('expo-image', () => ({ Image: () => null }));

import HunterPayoutScreen from '../../app/in-progress/[bountyId]/hunter/payout';

const BOUNTY = {
  id: 'b1', title: 'Garden cleanup', status: 'in_progress', amount: 20,
  user_id: 'poster', accepted_by: 'hunter', created_at: '2026-10-04T00:00:00Z',
};

function lifecycleFor(overrides: Record<string, unknown> = {}) {
  const { resolveBountyLifecycle } = jest.requireActual('../../lib/utils/bounty-lifecycle');
  const submission = { bounty_id: 'b1', hunter_id: 'hunter', status: 'pending', message: 'Done', proof_items: [], submitted_at: '2026-10-05T00:00:00Z' };
  const state = resolveBountyLifecycle({
    bounty: BOUNTY, role: 'hunter', viewerId: 'hunter', requestStatus: 'accepted',
    submissionStatus: 'pending', submittedAt: submission.submitted_at, submissionIsMine: true,
  });
  return {
    bounty: BOUNTY, role: 'hunter', state, otherParty: { id: 'poster', name: 'Pat', avatar: null }, applicationCount: 0,
    submission, requestStatus: 'accepted', requestRejectionSource: null, requestId: 'r1', hasDispute: false,
    disputeId: null, hasCancellationRequest: false, cancellationRequestedByRole: null, cancellation: null,
    isLoading: false, error: null, notFound: false, refresh: mockRefresh,
    ...overrides,
  };
}

beforeEach(() => {
  mockGetById.mockReset().mockResolvedValue(BOUNTY);
  mockGetAll.mockReset().mockResolvedValue([{ id: 'r1', status: 'accepted' }]);
  mockReplace.mockReset();
  mockRefresh.mockReset().mockResolvedValue(undefined);
  mockLifecycle = lifecycleFor();
});

describe('payout step after a failed load (HUN-03)', () => {
  it('a job that could not be read shows an error with Try again, not "not found"', async () => {
    mockGetById.mockResolvedValueOnce(null);
    const screen = render(<HunterPayoutScreen />);
    await waitFor(() => expect(screen.getByText("We couldn't load this job")).toBeTruthy());
    expect(screen.queryByText(/not found/i)).toBeNull();

    await act(async () => fireEvent.press(screen.getByText('Try again')));
    // Both sources the screen needs are read again.
    expect(mockGetById).toHaveBeenCalledTimes(2);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText("We couldn't load this job")).toBeNull());
  });

  it('a failed lifecycle read shows the error (not "Data not found") and Try again refreshes the lifecycle', async () => {
    mockLifecycle = lifecycleFor({ bounty: null, state: null, error: 'Network request failed' });
    const screen = render(<HunterPayoutScreen />);
    await waitFor(() => expect(screen.getByText("We couldn't load this job")).toBeTruthy());
    expect(screen.queryByText(/not found/i)).toBeNull();
    await act(async () => fireEvent.press(screen.getByText('Try again')));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('a failed application lookup is an error to retry, not a redirect to the apply page', async () => {
    mockGetAll.mockRejectedValueOnce(new Error('Network request failed'));
    const screen = render(<HunterPayoutScreen />);
    await waitFor(() => expect(screen.getByText("We couldn't load this job")).toBeTruthy());
    expect(mockGetAll).toHaveBeenCalledWith(expect.objectContaining({ throwOnError: true }));
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

describe('paid while the screen is open (#1178)', () => {
  it('the rating card appears as soon as the poster finishes the job, without reopening', async () => {
    const screen = render(<HunterPayoutScreen />);
    await waitFor(() => expect(mockGetAll).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText('rate the poster')).toBeNull());

    // Only the live job changes; this screen's own copy was read before.
    const { resolveBountyLifecycle } = jest.requireActual('../../lib/utils/bounty-lifecycle');
    const done = { ...BOUNTY, status: 'completed', completed_at: '2026-10-06T00:00:00Z' };
    mockLifecycle = lifecycleFor({
      bounty: done,
      state: resolveBountyLifecycle({
        bounty: done, role: 'hunter', viewerId: 'hunter', requestStatus: 'accepted', submissionStatus: 'approved', submissionIsMine: true,
      }),
    });
    screen.rerender(<HunterPayoutScreen />);
    await waitFor(() => expect(screen.getByText('rate the poster')).toBeTruthy());
    expect(mockGetById).toHaveBeenCalledTimes(1);
  });
});
