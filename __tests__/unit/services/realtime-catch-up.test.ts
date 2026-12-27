/**
 * Realtime does not replay events missed while a channel was down. After a
 * CHANNEL_ERROR / TIMED_OUT the channel rejoins on its own; that rejoin must
 * make the listeners refetch, and the drop must be reported (as a warning).
 */
const mockStatusCallbacks: Array<(status: string, err?: Error) => void> = [];
const mockReportError = jest.fn();

jest.mock('../../../lib/supabase', () => {
  const makeChannel = () => {
    const channel: any = {
      on: jest.fn(() => channel),
      subscribe: jest.fn((cb?: (status: string, err?: Error) => void) => {
        if (cb) mockStatusCallbacks.push(cb);
        return channel;
      }),
    };
    return channel;
  };
  return {
    supabase: {
      channel: jest.fn(() => makeChannel()),
      removeChannel: jest.fn(() => Promise.resolve('ok')),
    },
  };
});

jest.mock('../../../lib/services/monitoring', () => ({
  reportError: (...args: any[]) => mockReportError(...args),
  logClientError: jest.fn(),
  logClientInfo: jest.fn(),
}));

import { subscribeToFollowChanges } from '../../../lib/services/follow-realtime';
import { subscribeToNotifications } from '../../../lib/services/notification-realtime';
import {
  subscribeToConversationRows,
  subscribeToConversations,
  subscribeToMessages,
} from '../../../lib/services/supabase-messaging';

const cases: [string, (listener: (...args: any[]) => void) => () => void][] = [
  ['subscribeToConversations', l => subscribeToConversations('user-catchup', l)],
  ['subscribeToConversationRows', l => subscribeToConversationRows(['conv-catchup'], l)],
  ['subscribeToMessages', l => subscribeToMessages('conv-catchup', l)],
  ['subscribeToNotifications', l => subscribeToNotifications('user-catchup', l)],
  ['subscribeToFollowChanges', l => subscribeToFollowChanges('user-catchup', l)],
];

describe.each(cases)('%s', (_name, subscribe) => {
  beforeEach(() => {
    mockStatusCallbacks.length = 0;
    mockReportError.mockClear();
  });

  it('refetches when the channel comes back after an error, not on the first join', () => {
    const listener = jest.fn();
    const off = subscribe(listener);
    const onStatus = mockStatusCallbacks[mockStatusCallbacks.length - 1];
    expect(onStatus).toBeDefined();

    onStatus('SUBSCRIBED');
    expect(listener).not.toHaveBeenCalled();

    onStatus('CHANNEL_ERROR', new Error('socket closed'));
    expect(listener).not.toHaveBeenCalled();
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'realtime_channel_error', severity: 'warning' }),
      expect.objectContaining({ recovery: 'auto_retry' })
    );

    onStatus('SUBSCRIBED');
    expect(listener).toHaveBeenCalledTimes(1);
    // Called with no payload: "refetch", not a new row.
    expect(listener.mock.calls[0]).toEqual([]);

    // A second join without a drop in between does nothing.
    onStatus('SUBSCRIBED');
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });

  it('also catches up after a timeout', () => {
    const listener = jest.fn();
    const off = subscribe(listener);
    const onStatus = mockStatusCallbacks[mockStatusCallbacks.length - 1];

    onStatus('TIMED_OUT');
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'realtime_timed_out' }),
      expect.anything()
    );
    onStatus('SUBSCRIBED');
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });
});
