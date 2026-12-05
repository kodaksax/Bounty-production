/**
 * The offline queue sends an item only under the session of the user who
 * queued it. A device shared by two accounts must never send account A's
 * queued post, message or notification action as account B (INF-11).
 */

const mockProcessQueuedBounty = jest.fn();
const mockProcessQueuedMessage = jest.fn();
const mockMarkAsRead = jest.fn();
const mockReportError = jest.fn();

jest.mock('../../../lib/services/bounty-service', () => ({
  bountyService: { processQueuedBounty: (...args: unknown[]) => mockProcessQueuedBounty(...args) },
}));
jest.mock('../../../lib/services/message-service', () => ({
  messageService: { processQueuedMessage: (...args: unknown[]) => mockProcessQueuedMessage(...args) },
}));
jest.mock('../../../lib/services/notification-service', () => ({
  notificationService: {
    markAsRead: (...args: unknown[]) => mockMarkAsRead(...args),
    markAsUnread: jest.fn(),
    archiveNotifications: jest.fn(),
  },
}));
jest.mock('../../../lib/services/monitoring', () => ({
  reportError: (...args: unknown[]) => mockReportError(...args),
}));
jest.mock('lib/utils/error-logger', () => ({
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

type Service = typeof import('../../../lib/services/offline-queue-service');

async function loadServiceWith(stored: unknown[] | null): Promise<Service> {
  (AsyncStorage.getItem as jest.Mock).mockResolvedValueOnce(stored ? JSON.stringify(stored) : null);
  let mod!: Service;
  jest.isolateModules(() => {
    mod = require('../../../lib/services/offline-queue-service');
  });
  // let loadQueue() resolve
  await new Promise((r) => setImmediate(r));
  return mod;
}

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

const storedItem = (over: Record<string, unknown>) => ({
  timestamp: 1,
  retryCount: 0,
  lastAttempt: 0,
  status: 'pending',
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockProcessQueuedBounty.mockResolvedValue({ id: 'b1' });
  mockProcessQueuedMessage.mockResolvedValue({ id: 'm1' });
  mockMarkAsRead.mockResolvedValue(undefined);
});

describe('offline queue ownership', () => {
  it('sends nothing until AuthProvider reports who is signed in', async () => {
    const { offlineQueueService } = await loadServiceWith([
      storedItem({
        id: 'message-1',
        type: 'message',
        data: { conversationId: 'c1', text: 'hi', senderId: USER_A },
      }),
    ]);

    await offlineQueueService.processQueue();
    await flush();

    expect(mockProcessQueuedMessage).not.toHaveBeenCalled();
    expect(offlineQueueService.getQueue()).toHaveLength(1);
  });

  it("drops another account's items when a different user signs in, and never sends them", async () => {
    const { offlineQueueService } = await loadServiceWith([
      storedItem({
        id: 'bounty-a',
        type: 'bounty',
        data: { bounty: { title: 'Mow my lawn', poster_id: USER_A } },
      }),
      storedItem({
        id: 'message-a',
        type: 'message',
        data: { conversationId: 'c1', text: 'private note', senderId: USER_A },
      }),
      // Queued by an older build: no ownerId and no owner in the payload.
      storedItem({
        id: 'notif-legacy',
        type: 'notification_action',
        data: { action: 'mark_read', notificationIds: ['n1'] },
      }),
      storedItem({
        id: 'message-b',
        type: 'message',
        ownerId: USER_B,
        data: { conversationId: 'c2', text: 'mine', senderId: USER_B },
      }),
    ]);

    await offlineQueueService.setActiveUser(USER_B);
    await flush();

    expect(mockProcessQueuedBounty).not.toHaveBeenCalled();
    expect(mockMarkAsRead).not.toHaveBeenCalled();
    expect(mockProcessQueuedMessage).toHaveBeenCalledTimes(1);
    expect(mockProcessQueuedMessage.mock.calls[0][2]).toBe(USER_B);
    expect(offlineQueueService.getQueue()).toHaveLength(0);

    // The stored copy no longer holds account A's text.
    const writes = (AsyncStorage.setItem as jest.Mock).mock.calls.map((c) => c[1] as string);
    expect(writes[writes.length - 1]).not.toContain('private note');
  });

  it('records the owner on enqueue, including for notification actions', async () => {
    const { offlineQueueService } = await loadServiceWith(null);
    await offlineQueueService.setActiveUser(USER_A);
    mockMarkAsRead.mockRejectedValue(new Error('offline'));

    const item = await offlineQueueService.enqueue('notification_action', {
      action: 'mark_read',
      notificationIds: ['n1'],
    });

    expect(item.ownerId).toBe(USER_A);
  });

  it('pauses while signed out and discards everything at sign-out', async () => {
    const { offlineQueueService } = await loadServiceWith([
      storedItem({
        id: 'message-a',
        type: 'message',
        ownerId: USER_A,
        data: { conversationId: 'c1', text: 'hi', senderId: USER_A },
      }),
    ]);

    await offlineQueueService.setActiveUser(null);
    await offlineQueueService.processQueue();
    expect(mockProcessQueuedMessage).not.toHaveBeenCalled();

    await offlineQueueService.clearAll();
    expect(offlineQueueService.getQueue()).toHaveLength(0);
    expect(AsyncStorage.setItem).toHaveBeenLastCalledWith('offline-queue-v1', '[]');
  });

  it('keeps the items of a user who signed in before the sign-out cleanup ran', async () => {
    const { offlineQueueService } = await loadServiceWith([
      storedItem({
        id: 'message-a',
        type: 'message',
        ownerId: USER_A,
        data: { conversationId: 'c1', text: 'a', senderId: USER_A },
      }),
      storedItem({
        id: 'message-b',
        type: 'message',
        ownerId: USER_B,
        status: 'failed',
        data: { conversationId: 'c2', text: 'b', senderId: USER_B },
      }),
    ]);
    mockProcessQueuedMessage.mockRejectedValue(new Error('offline'));

    await offlineQueueService.setActiveUser(USER_B);
    await offlineQueueService.clearAll();

    expect(offlineQueueService.getQueue().map((i) => i.id)).toEqual(['message-b']);
  });

  it('records an item it gives up on, instead of only printing it', async () => {
    const { offlineQueueService } = await loadServiceWith([
      storedItem({
        id: 'message-a',
        type: 'message',
        ownerId: USER_A,
        retryCount: 3,
        data: { conversationId: 'c1', text: 'hi', senderId: USER_A },
      }),
    ]);

    await offlineQueueService.setActiveUser(USER_A);
    await flush();

    expect(offlineQueueService.getQueue()[0].status).toBe('failed');
    expect(mockReportError).toHaveBeenCalledTimes(1);
    const [appError, options] = mockReportError.mock.calls[0];
    expect(appError.operation).toBe('offline_queue.message');
    expect(options).toEqual({ recovery: 'gave_up' });
  });

  it('gives a failed item fresh retries when the connection comes back', async () => {
    const { offlineQueueService } = await loadServiceWith([
      storedItem({
        id: 'message-a',
        type: 'message',
        ownerId: USER_A,
        retryCount: 3,
        status: 'failed',
        data: { conversationId: 'c1', text: 'hi', senderId: USER_A },
      }),
    ]);
    await offlineQueueService.setActiveUser(USER_A);

    await offlineQueueService.flushQueue();
    await flush();

    expect(mockProcessQueuedMessage).toHaveBeenCalledTimes(1);
    expect(offlineQueueService.getQueue()).toHaveLength(0);
  });
});
