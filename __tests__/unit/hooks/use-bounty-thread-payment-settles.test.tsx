/**
 * An open conversation notices its payment settling (#1155).
 *
 * A card payment settles after the job is finished, in bounty_payments, which is
 * not published to Realtime, and the job row doesn't change. The thread read the
 * state once and kept it until it was reopened.
 */
import { act, renderHook } from '@testing-library/react-native';

const mockGetById = jest.fn();
const mockSettlement = jest.fn();

jest.mock('expo-router', () => ({ useFocusEffect: jest.fn() }));
jest.mock('lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn().mockResolvedValue([]), getAllWithDetails: jest.fn().mockResolvedValue([]) },
}));
jest.mock('lib/services/bounty-service', () => ({ bountyService: { getById: (...a: unknown[]) => mockGetById(...a) } }));
jest.mock('lib/services/cancellation-service', () => ({
  cancellationService: { getCancellationByBountyId: jest.fn().mockResolvedValue(null) },
}));
jest.mock('lib/services/completion-service', () => ({
  completionService: {
    getSubmission: jest.fn().mockResolvedValue(null),
    getReady: jest.fn().mockResolvedValue(null),
    subscribeSubmission: jest.fn(() => () => {}),
  },
}));
jest.mock('lib/services/bounty-payments-service', () => ({
  getBountyPaymentSettlementStates: (...a: unknown[]) => mockSettlement(...a),
}));
jest.mock('lib/services/dispute-service', () => ({ disputeService: { getDisputeByBountyId: jest.fn().mockResolvedValue(null) } }));
jest.mock('lib/services/supabase-messaging', () => ({ fetchConversations: jest.fn().mockResolvedValue([]) }));
jest.mock('lib/services/public-names', () => ({ fetchPublicPeople: jest.fn().mockResolvedValue(new Map()), usableName: () => null }));
jest.mock('lib/supabase', () => {
  const channel: any = { on: jest.fn(() => channel), subscribe: jest.fn(() => channel) };
  return { supabase: { channel: jest.fn(() => channel), removeChannel: jest.fn() } };
});

import { useBountyThread } from '../../../hooks/useBountyThread';
import { PAYING_POLL_MS, PAYING_POLL_STOP_MS } from '../../../lib/utils/stage-progress';

const answer = (state: string) => new Map([['b1', state]]);
const tick = (ms = PAYING_POLL_MS) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
async function open(job: Record<string, unknown> = {}) {
  mockGetById.mockResolvedValue({
    id: 'b1', status: 'completed', poster_id: 'p1', accepted_by: 'h1', title: 'Garage', payment_architecture_version: 2, ...job,
  });
  const hook = renderHook(() => useBountyThread({ bountyId: 'b1', role: 'hunter', viewerId: 'h1' }));
  await tick(0);
  return hook;
}

beforeEach(() => {
  jest.useFakeTimers();
  mockGetById.mockReset();
  mockSettlement.mockReset();
});
afterEach(() => jest.useRealTimers());

describe('useBountyThread payment state', () => {
  it('shows the payment as settled soon after it settles, then stops asking', async () => {
    mockSettlement.mockResolvedValue(answer('pending'));
    const { result } = await open();
    expect(result.current.paymentState).toBe('pending');

    await tick();
    expect(result.current.paymentState).toBe('pending');
    mockSettlement.mockResolvedValue(answer('released'));
    await tick();
    expect(result.current.paymentState).toBe('released');

    const asked = mockSettlement.mock.calls.length;
    await tick(PAYING_POLL_MS * 5);
    expect(mockSettlement).toHaveBeenCalledTimes(asked);
    // Only the payment was asked for, not the whole job again.
    expect(mockGetById).toHaveBeenCalledTimes(1);
  });

  it('a failed read keeps what is on screen and the next one still counts', async () => {
    mockSettlement.mockResolvedValue(answer('pending'));
    const { result } = await open();
    mockSettlement.mockRejectedValueOnce(new Error('offline'));
    await tick();
    expect(result.current.paymentState).toBe('pending');
    mockSettlement.mockResolvedValue(answer('released'));
    await tick();
    expect(result.current.paymentState).toBe('released');
  });

  it('gives up after a minute instead of asking for as long as the chat is open', async () => {
    mockSettlement.mockResolvedValue(answer('unknown'));
    await open();
    await tick(PAYING_POLL_STOP_MS + PAYING_POLL_MS);
    const asked = mockSettlement.mock.calls.length;
    expect(asked).toBeLessThanOrEqual(1 + PAYING_POLL_STOP_MS / PAYING_POLL_MS);
    await tick(PAYING_POLL_STOP_MS);
    expect(mockSettlement).toHaveBeenCalledTimes(asked);
  });

  it('never has two reads going at once', async () => {
    mockSettlement.mockResolvedValueOnce(answer('pending'));
    await open();
    mockSettlement.mockReturnValue(new Promise(() => {}));
    await tick(PAYING_POLL_MS * 4);
    expect(mockSettlement).toHaveBeenCalledTimes(2);
  });

  it('asks nothing for a wallet job, or one still under way', async () => {
    const wallet = await open({ payment_architecture_version: 1 });
    expect(wallet.result.current.paymentState).toBe('released');
    const working = await open({ status: 'in_progress' });
    expect(working.result.current.paymentState).toBeNull();
    await tick(PAYING_POLL_MS * 3);
    expect(mockSettlement).not.toHaveBeenCalled();
  });

  it('stops when the chat is closed', async () => {
    mockSettlement.mockResolvedValue(answer('pending'));
    const { unmount } = await open();
    unmount();
    await tick(PAYING_POLL_MS * 3);
    expect(mockSettlement).toHaveBeenCalledTimes(1);
  });
});
