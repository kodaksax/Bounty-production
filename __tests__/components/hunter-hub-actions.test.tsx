/**
 * The hunter's job hub (app/in-progress/[bountyId]/hunter/index.tsx) when it
 * renders a working stage itself (the forward to the work screen couldn't be
 * decided, e.g. the application lookup failed): its buttons still lead
 * somewhere (HUN-14). "Tell Pat it's done" opens the send-work step, "I can't
 * do this job any more" the cancellation request, "See my wallet" the wallet.
 */
import { act, render } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';

const mockPush = jest.fn();
const mockReplace = jest.fn();
let mockStageProps: any = null;
let mockLifecycle: Record<string, unknown> = {};

jest.mock('expo-router', () => ({
  useFocusEffect: jest.fn(),
  useLocalSearchParams: () => ({ bountyId: 'b1' }),
  useRouter: () => ({ push: mockPush, replace: mockReplace, back: jest.fn(), canGoBack: () => true }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../components/hunter/hunter-stage-view', () => ({
  HunterStageScreen: (props: any) => {
    mockStageProps = props;
    return null;
  },
}));
jest.mock('../../components/ui/skeleton-loaders', () => ({ HunterDashboardSkeleton: () => null }));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { user: { id: 'hunter' } }, isLoading: false }),
}));
jest.mock('../../hooks/useBountyLifecycle', () => ({ useBountyLifecycle: () => mockLifecycle }));
jest.mock('../../hooks/usePayingSlow', () => ({ usePayingSlow: () => false }));
jest.mock('../../lib/my-jobs/side-labels-store', () => ({ useWorksBothSides: () => false }));
jest.mock('../../lib/services/focus-analytics', () => ({ trackWorkspacePrimaryTapped: jest.fn() }));
jest.mock('../../lib/services/application-withdrawal', () => ({ discardApplication: jest.fn(), withdrawApplication: jest.fn() }));
jest.mock('../../lib/services/bounty-request-service', () => ({ bountyRequestService: { getAll: jest.fn(async () => []) } }));

import HunterFlowIndex from '../../app/in-progress/[bountyId]/hunter/index';

const BOUNTY = { id: 'b1', title: 'Garden cleanup', status: 'in_progress', amount: 20, user_id: 'poster', accepted_by: 'hunter' };

function lifecycleFor(overrides: Record<string, unknown> = {}) {
  const { resolveBountyLifecycle } = jest.requireActual('../../lib/utils/bounty-lifecycle');
  const state = resolveBountyLifecycle({ bounty: BOUNTY, role: 'hunter', viewerId: 'hunter', requestStatus: 'accepted' });
  return {
    bounty: BOUNTY, role: 'hunter', state, otherParty: { id: 'poster', name: 'Pat', avatar: null }, applicationCount: 0,
    // The application lookup degraded: no forward, the stage renders here.
    submission: null, requestStatus: null, requestRejectionSource: null, requestId: null, hasDispute: false,
    disputeId: null, hasCancellationRequest: false, cancellationRequestedByRole: null, cancellation: null,
    isLoading: false, error: null, notFound: false, refresh: jest.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  mockPush.mockReset();
  mockReplace.mockReset();
  mockStageProps = null;
  mockLifecycle = lifecycleFor();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  (Alert.alert as jest.Mock).mockClear();
});

afterEach(() => jest.restoreAllMocks());

function renderHub() {
  render(<HunterFlowIndex />);
  expect(mockStageProps).not.toBeNull();
  expect(mockReplace).not.toHaveBeenCalled();
  return mockStageProps;
}

describe('hub actions for a working stage (HUN-14)', () => {
  it("tell_done opens the send-work step", () => {
    const props = renderHub();
    act(() => props.onAction('tell_done'));
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/in-progress/[bountyId]/hunter/review-and-verify', params: { bountyId: 'b1' } });
  });

  it("cant_do opens the cancellation request", () => {
    const props = renderHub();
    act(() => props.onAction('cant_do'));
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/bounty/[id]/cancel', params: { id: 'b1' } });
  });

  it('cant_do with a request already pending says so instead', () => {
    mockLifecycle = lifecycleFor({ cancellation: { requesterType: 'hunter' }, hasCancellationRequest: true });
    const props = renderHub();
    act(() => props.onAction('cant_do'));
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockStageProps.toast).toBe('Waiting on Pat to respond to your request.');
  });

  it('cant_do with a dispute open points there', () => {
    mockLifecycle = lifecycleFor({ hasDispute: true, disputeId: 'd1' });
    const props = renderHub();
    act(() => props.onAction('cant_do'));
    expect(mockPush).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith('Dispute open', expect.any(String));
  });

  it('see_wallet opens the wallet', () => {
    const props = renderHub();
    act(() => props.onAction('see_wallet'));
    expect(mockPush).toHaveBeenCalledWith(expect.stringContaining('wallet'));
  });
});

describe('"Back to My Jobs" (PostHog Inbox 01a28170-9d80-7caf-a77b-437edb0c89f7)', () => {
  it('opens My Jobs even when there is history to go back to', () => {
    // After an offer sent from the feed's job sheet, the history behind the
    // hub is the feed; router.back() landed there for every tap in 30 days.
    const { bountyAppTabPath } = jest.requireActual('../../lib/navigation/bounty-app-tab');
    const props = renderHub();
    act(() => props.onAction('back_to_jobs'));
    expect(mockReplace).toHaveBeenCalledWith(bountyAppTabPath('messages', 'inProgress'));
  });
});
