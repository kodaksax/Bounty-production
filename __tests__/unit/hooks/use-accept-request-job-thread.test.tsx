// Thread per job: when accepting someone, the conversation set up for the job
// is that job's own thread with them, on every path, including the fallback
// when rpc_create_conversation fails and the "Retry Messaging Setup" button.
// The pair-keyed open (messageService.getOrCreateConversation →
// rpc_get_or_create_dm_conversation) returned whichever conversation the two
// already had, often another job's. The fallback is the job's thread on
// Supabase, never a device-only conversation the hunter could not see.

import { act, renderHook } from '@testing-library/react-native';
import { Alert } from 'react-native';

const mockAcceptRequest = jest.fn();
const mockRpc = jest.fn();
const mockJobConversation = jest.fn();
const mockPairConversation = jest.fn();
const mockDeviceConversation = jest.fn();
const mockPush = jest.fn();

jest.mock('lib/services/bounty-request-service', () => ({
  bountyRequestService: { acceptRequest: (...a: unknown[]) => mockAcceptRequest(...a) },
}));
jest.mock('lib/services/bounty-service', () => ({ bountyService: { getById: jest.fn() } }));
jest.mock('lib/services/message-service', () => ({
  messageService: {
    getOrCreateJobConversation: (...a: unknown[]) => mockDeviceConversation(...a),
    getOrCreateConversation: (...a: unknown[]) => mockPairConversation(...a),
    sendMessage: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('lib/services/monitoring', () => ({ logClientError: jest.fn(), logClientInfo: jest.fn() }));
jest.mock('lib/services/navigation-intent', () => ({
  navigationIntent: { setPendingConversationId: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('lib/services/supabase-messaging', () => ({
  sendMessage: jest.fn().mockResolvedValue(undefined),
  getOrCreateJobThread: (...a: unknown[]) => mockJobConversation(...a),
}));
jest.mock('lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: { rpc: (...a: unknown[]) => mockRpc(...a) },
}));
jest.mock('expo-router', () => ({ router: { push: (...a: unknown[]) => mockPush(...a) } }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useAcceptRequest } = require('hooks/useAcceptRequest');

const request = {
  id: 'req-1',
  bounty_id: 'b1',
  hunter_id: 'hunter-1',
  status: 'pending',
  profile: { username: 'Ada' },
  bounty: { id: 'b1', title: 'Walk my dog', amount: 50, is_for_honor: false, funding_mode: 'at_accept' },
};

function setup() {
  const noop = jest.fn();
  const asyncNoop = jest.fn().mockResolvedValue(undefined);
  const { result } = renderHook(() =>
    useAcceptRequest({
      currentUserId: 'poster-1',
      bountyRequests: [request],
      myBounties: [],
      setBountyRequests: noop,
      setMyBounties: noop,
      setInProgressBounties: noop,
      setIsLoading: noop,
      setError: noop,
      loadMyBounties: asyncNoop,
      loadInProgress: asyncNoop,
      loadRequestsForMyBounties: asyncNoop,
      setActiveScreen: noop,
      ensureFunded: jest.fn().mockResolvedValue(true),
    })
  );
  return result;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAcceptRequest.mockResolvedValue({ id: 'req-1', hunter_id: 'hunter-1', bounty_id: 'b1' });
  // rpc_create_conversation fails, so the fallback runs.
  mockRpc.mockImplementation(async (name: string) =>
    name === 'rpc_create_conversation' ? { data: null, error: { message: 'offline' } } : { data: null, error: null }
  );
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

it('the fallback opens this job’s thread with them, never the pair’s conversation', async () => {
  mockJobConversation.mockResolvedValue({ id: 'job-thread' });
  const result = setup();
  await act(async () => {
    await result.current.handleAcceptRequest('req-1');
  });
  expect(mockJobConversation).toHaveBeenCalledWith('poster-1', 'hunter-1', 'b1');
  expect(mockPairConversation).not.toHaveBeenCalled();
  expect(mockDeviceConversation).not.toHaveBeenCalled();
});

it('"Retry Messaging Setup" opens this job’s thread too', async () => {
  // Fallback fails as well, so the poster is offered the retry.
  mockJobConversation.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ id: 'job-thread' });
  const result = setup();
  await act(async () => {
    await result.current.handleAcceptRequest('req-1');
  });
  const call = (Alert.alert as jest.Mock).mock.calls.find((c) => c[0] === 'Bounty Accepted - Messaging Setup Needed');
  expect(call).toBeTruthy();
  const retry = (call![2] as { text: string; onPress: () => Promise<void> }[]).find((b) => b.text === 'Retry Messaging Setup')!;
  await act(async () => {
    await retry.onPress();
  });
  expect(mockJobConversation).toHaveBeenLastCalledWith('poster-1', 'hunter-1', 'b1');
  expect(mockPairConversation).not.toHaveBeenCalled();
  expect(mockDeviceConversation).not.toHaveBeenCalled();
  expect(mockPush).toHaveBeenCalledWith('/tabs/messenger/job-thread');
});

it('tells the poster messaging still needs setting up when the job thread cannot be opened', async () => {
  mockJobConversation.mockRejectedValue(new Error('offline'));
  const result = setup();
  await act(async () => {
    await result.current.handleAcceptRequest('req-1');
  });
  expect((Alert.alert as jest.Mock).mock.calls.some((c) => c[0] === 'Bounty Accepted - Messaging Setup Needed')).toBe(true);
  expect(mockDeviceConversation).not.toHaveBeenCalled();
});
