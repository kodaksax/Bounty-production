/**
 * Reads that fail must be distinguishable from empty results, and a failed
 * "mark read" must reach the caller so it can put the unread badge back.
 */
const mockMessagesQuery = jest.fn();
const mockMarkReadUpdate = jest.fn();

jest.mock('../../../lib/supabase', () => ({
  supabase: {
    from: jest.fn((table: string) => {
      if (table === 'messages') {
        return {
          select: () => ({ eq: () => ({ order: () => mockMessagesQuery() }) }),
        };
      }
      return {
        update: () => ({ eq: () => ({ eq: () => mockMarkReadUpdate() }) }),
      };
    }),
  },
}));

jest.mock('../../../lib/services/monitoring', () => ({
  logClientError: jest.fn(),
  logClientInfo: jest.fn(),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  fetchMessages,
  getCachedMessages,
  markAsRead,
} from '../../../lib/services/supabase-messaging';

const CONV = '11111111-2222-4333-8444-555555555555';
const saved = [
  { id: 'm-1', conversationId: CONV, senderId: 'u-2', text: 'saved', createdAt: '2026-12-01T00:00:00Z', status: 'sent' },
];

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  (AsyncStorage.getItem as jest.Mock).mockResolvedValue(JSON.stringify(saved));
});

afterEach(() => {
  (console.error as jest.Mock).mockRestore?.();
});

describe('fetchMessages', () => {
  it('falls back to the saved copy by default', async () => {
    mockMessagesQuery.mockResolvedValue({ data: null, error: { message: 'timeout' } });
    await expect(fetchMessages(CONV)).resolves.toEqual(saved);
  });

  it('throws with throwOnError, so the caller can tell a failure from an empty chat', async () => {
    const failure = { message: 'timeout', code: '57014' };
    mockMessagesQuery.mockResolvedValue({ data: null, error: failure });
    await expect(fetchMessages(CONV, { throwOnError: true })).rejects.toEqual(failure);
  });

  it('getCachedMessages returns the saved copy', async () => {
    await expect(getCachedMessages(CONV)).resolves.toEqual(saved);
  });
});

describe('markAsRead', () => {
  it('throws when the update fails', async () => {
    mockMarkReadUpdate.mockResolvedValue({ error: { message: 'permission denied', code: '42501' } });
    await expect(markAsRead(CONV, 'user-1')).rejects.toEqual(
      expect.objectContaining({ code: '42501' })
    );
  });

  it('resolves when the update succeeds', async () => {
    mockMarkReadUpdate.mockResolvedValue({ error: null });
    await expect(markAsRead(CONV, 'user-1')).resolves.toBeUndefined();
  });
});
