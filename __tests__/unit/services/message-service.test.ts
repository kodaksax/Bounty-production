/**
 * Unit tests for Message Service - Conversation Deduplication
 */

// Mock dependencies before imports
jest.mock('../../../lib/supabase', () => ({
  supabase: {
    from: jest.fn(),
    rpc: jest.fn(),
  },
}));

jest.mock('../../../lib/services/messaging', () => ({
  listConversations: jest.fn(),
  getConversation: jest.fn(),
  getMessages: jest.fn(),
  sendMessage: jest.fn(),
  createConversation: jest.fn(),
  markAsRead: jest.fn(),
  getOrCreateConversation: jest.fn(),
  on: jest.fn(),
  off: jest.fn(),
}));

jest.mock('../../../lib/services/supabase-messaging', () => ({
  fetchConversations: jest.fn(),
  fetchMessages: jest.fn(),
  fetchMessagesForConversations: jest.fn(),
  getOrCreateConversation: jest.fn(),
  createConversation: jest.fn(),
  sendMessage: jest.fn(),
}));

jest.mock('../../../lib/services/monitoring', () => ({
  logClientError: jest.fn(),
  logClientInfo: jest.fn(),
}));

jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: {
    trackEvent: jest.fn(),
    incrementUserProperty: jest.fn(),
  },
}));

jest.mock('../../../lib/services/offline-queue-service', () => ({
  offlineQueueService: {
    enqueue: jest.fn(),
  },
}));

jest.mock('@react-native-community/netinfo', () => ({
  fetch: jest.fn().mockResolvedValue({ isConnected: true }),
}));

jest.mock('../../../lib/utils/data-utils', () => ({
  getCurrentUserId: jest.fn().mockReturnValue('current-user-id'),
}));

// Mock E2E encryption modules so tests don't need native crypto deps
jest.mock('../../../lib/security/encryption-utils', () => ({
  encryptMessage: jest.fn(),
  decryptMessage: jest.fn(),
}));

jest.mock('../../../lib/services/e2e-key-service', () => ({
  e2eKeyService: {
    getOrGenerateKeyPair: jest.fn().mockResolvedValue(null),
    getRecipientPublicKey: jest.fn().mockResolvedValue(null),
    publishPublicKey: jest.fn().mockResolvedValue(undefined),
    clearCachedPublicKey: jest.fn().mockResolvedValue(undefined),
    deleteLocalKeyPair: jest.fn().mockResolvedValue(undefined),
  },
}));

import * as encryptionUtils from '../../../lib/security/encryption-utils';
import { e2eKeyService } from '../../../lib/services/e2e-key-service';
import { messageService } from '../../../lib/services/message-service';
import * as localMessaging from '../../../lib/services/messaging';
import * as supabaseMessaging from '../../../lib/services/supabase-messaging';
import { supabase } from '../../../lib/supabase';

const mockSupabaseMessaging = supabaseMessaging as jest.Mocked<typeof supabaseMessaging>;
const mockLocalMessaging = localMessaging as jest.Mocked<typeof localMessaging>;
const mockEncryption = encryptionUtils as jest.Mocked<typeof encryptionUtils>;
const mockKeyService = e2eKeyService as jest.Mocked<typeof e2eKeyService>;

describe('Message Service - Conversation Deduplication', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('getOrCreateConversation', () => {
    it('should use Supabase getOrCreateConversation for 1:1 chats to prevent duplicates', async () => {
      const existingConversation = {
        id: 'existing-conv-id',
        name: 'Test User',
        isGroup: false,
        participantIds: ['current-user-id', 'other-user-id'],
        updatedAt: new Date().toISOString(),
      };

      mockSupabaseMessaging.getOrCreateConversation.mockResolvedValue(existingConversation);

      const result = await messageService.getOrCreateConversation(['other-user-id'], 'Test User');

      // Verify Supabase getOrCreateConversation was called (which checks for existing convos)
      expect(mockSupabaseMessaging.getOrCreateConversation).toHaveBeenCalledWith(
        'current-user-id',
        'other-user-id',
        undefined
      );

      // Verify the existing conversation was returned
      expect(result.id).toBe('existing-conv-id');
    });

    it('should return existing conversation when one already exists between users', async () => {
      const existingConversation = {
        id: 'existing-1:1-conversation',
        name: 'Other User',
        isGroup: false,
        participantIds: ['current-user-id', 'other-user-id'],
        updatedAt: new Date().toISOString(),
      };

      mockSupabaseMessaging.getOrCreateConversation.mockResolvedValue(existingConversation);

      // Call getOrCreateConversation multiple times with same participants
      const result1 = await messageService.getOrCreateConversation(['other-user-id'], 'Other User');

      const result2 = await messageService.getOrCreateConversation(['other-user-id'], 'Other User');

      // Both calls should return the same conversation ID
      expect(result1.id).toBe('existing-1:1-conversation');
      expect(result2.id).toBe('existing-1:1-conversation');
    });

    it('should pass bountyId to supabase getOrCreateConversation', async () => {
      const conversation = {
        id: 'conv-with-bounty',
        name: 'Poster',
        isGroup: false,
        bountyId: 'bounty-123',
        participantIds: ['current-user-id', 'poster-id'],
        updatedAt: new Date().toISOString(),
      };

      mockSupabaseMessaging.getOrCreateConversation.mockResolvedValue(conversation);

      await messageService.getOrCreateConversation(['poster-id'], 'Poster', 'bounty-123');

      expect(mockSupabaseMessaging.getOrCreateConversation).toHaveBeenCalledWith(
        'current-user-id',
        'poster-id',
        'bounty-123'
      );
    });

    it('should fall back to local messaging when Supabase fails', async () => {
      mockSupabaseMessaging.getOrCreateConversation.mockRejectedValue(new Error('Supabase error'));

      const localConversation = {
        id: 'local-conv-id',
        name: 'User',
        isGroup: false,
        participantIds: ['current-user-id', 'other-user-id'],
        updatedAt: new Date().toISOString(),
      };

      mockLocalMessaging.getOrCreateConversation.mockResolvedValue(localConversation);

      const result = await messageService.getOrCreateConversation(['other-user-id'], 'User');

      // Verify local fallback was used
      expect(mockLocalMessaging.getOrCreateConversation).toHaveBeenCalled();
      expect(result.id).toBe('local-conv-id');
    });

    it('should use local messaging for group conversations (more than 2 participants)', async () => {
      const groupConversation = {
        id: 'group-conv-id',
        name: 'Group Chat',
        isGroup: true,
        participantIds: ['current-user-id', 'user-1', 'user-2'],
        updatedAt: new Date().toISOString(),
      };

      mockLocalMessaging.getOrCreateConversation.mockResolvedValue(groupConversation);

      const result = await messageService.getOrCreateConversation(
        ['user-1', 'user-2'],
        'Group Chat'
      );

      // For group chats, should use local messaging directly
      expect(mockLocalMessaging.getOrCreateConversation).toHaveBeenCalled();
      // Supabase should not be called for group chats
      expect(mockSupabaseMessaging.getOrCreateConversation).not.toHaveBeenCalled();
      expect(result.id).toBe('group-conv-id');
    });
  });
});

describe('Misc Message Service behaviors', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('should queue message when offline', async () => {
    mockLocalMessaging.getConversation.mockResolvedValue({
      id: 'conv-offline',
      participantIds: ['current-user-id', 'recipient-id'],
      updatedAt: new Date().toISOString(),
    } as any);

    const NetInfo = require('@react-native-community/netinfo');
    NetInfo.fetch.mockResolvedValueOnce({ isConnected: false });

    const offlineQueue = require('../../../lib/services/offline-queue-service');

    const res = await messageService.sendMessage('conv-offline', 'Offline message');

    expect(offlineQueue.offlineQueueService.enqueue).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        conversationId: 'conv-offline',
        senderId: 'current-user-id',
        tempId: expect.stringMatching(/^temp-/),
        text: expect.any(String),
        // The id the queued insert will carry, so a replay can't duplicate it.
        clientMessageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      })
    );

    expect(res.message.status).toBe('sending');
    // Queued, not sent: callers must not report it as delivered.
    expect(res.queued).toBe(true);
  });

  it('returns error when sanitizeMessage throws', async () => {
    const sanit = require('../../../lib/utils/sanitization');
    jest.spyOn(sanit, 'sanitizeMessage').mockImplementationOnce(() => {
      throw new Error('bad input');
    });

    const result = await messageService.sendMessage('conv-1', 'x');
    expect(result.error).toBe('bad input');
  });

  it('markAsRead calls messagingService.markAsRead with userId', async () => {
    const messaging = require('../../../lib/services/messaging');
    await messageService.markAsRead('conv-1');
    expect(messaging.markAsRead).toHaveBeenCalledWith('conv-1', 'current-user-id');
  });

  it('getAllConversationsWithUser filters conversations by participant', async () => {
    mockLocalMessaging.listConversations.mockResolvedValue([
      { id: 'a', participantIds: ['current-user-id', 'other'] },
      { id: 'b', participantIds: ['current-user-id'] },
    ] as any);

    const result = await messageService.getAllConversationsWithUser('other');
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('a');
  });

  it('getAllMessagesWithUser aggregates and sorts messages from multiple convos', async () => {
    jest
      .spyOn(messageService, 'getAllConversationsWithUser')
      .mockResolvedValue([{ id: 'c1' }, { id: 'c2' }] as any);

    jest.spyOn(messageService, 'getMessages').mockImplementation(async convId => {
      if (convId === 'c1')
        return [
          {
            id: 'm1',
            conversationId: 'c1',
            senderId: 'u1',
            text: 'a',
            createdAt: '2024-01-02T00:00:00',
          } as any,
        ];
      return [
        {
          id: 'm2',
          conversationId: 'c2',
          senderId: 'u2',
          text: 'b',
          createdAt: '2023-12-31T23:00:00',
        } as any,
      ];
    });

    const result = await messageService.getAllMessagesWithUser('other');
    expect(result.map(m => m.id)).toEqual(['m2', 'm1']);
  });

  it('reportMessage returns not found when message absent', async () => {
    mockLocalMessaging.getMessages.mockResolvedValue([]);
    const res = await messageService.reportMessage('not-found');
    expect(res.success).toBe(false);
    expect(res.error).toBe('Message not found');
  });

  it('reportMessage returns success when message present', async () => {
    mockLocalMessaging.getMessages.mockResolvedValue([
      {
        id: 'msg-123',
        conversationId: 'c1',
        senderId: 'u1',
        text: 'ok',
        createdAt: new Date().toISOString(),
      } as any,
    ]);
    const res = await messageService.reportMessage('msg-123');
    expect(res.success).toBe(true);
  });

  it('updateMessageStatus calls sendMessage when message exists', async () => {
    mockLocalMessaging.getMessages.mockResolvedValue([
      {
        id: 'm1',
        conversationId: 'c1',
        senderId: 's1',
        text: 'hi',
        createdAt: new Date().toISOString(),
      } as any,
    ]);
    mockLocalMessaging.sendMessage.mockResolvedValue({} as any);
    await messageService.updateMessageStatus('m1', 'delivered');
    expect(mockLocalMessaging.sendMessage).toHaveBeenCalledWith('c1', 'hi', 's1');
  });

  it('updateMessageStatus does nothing when message missing', async () => {
    mockLocalMessaging.getMessages.mockResolvedValue([]);
    await messageService.updateMessageStatus('nope', 'read');
    expect(mockLocalMessaging.sendMessage).not.toHaveBeenCalled();
  });

  it('getConversations forwards current user id', async () => {
    mockLocalMessaging.listConversations.mockResolvedValue([{ id: 'x' }] as any);
    const res = await messageService.getConversations();
    expect(mockLocalMessaging.listConversations).toHaveBeenCalledWith('current-user-id');
    expect(res).toHaveLength(1);
  });

  it('getConversation forwards id', async () => {
    mockLocalMessaging.getConversation.mockResolvedValue({ id: 'conv-99' } as any);
    const res = await messageService.getConversation('conv-99');
    expect(mockLocalMessaging.getConversation).toHaveBeenCalledWith('conv-99');
    expect(res.id).toBe('conv-99');
  });
});

describe('Message Service - E2E Encryption', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('sendMessage', () => {
    it('should encrypt message when recipient public key is available', async () => {
      const conversation = {
        id: 'conv-1',
        name: 'Chat',
        isGroup: false,
        participantIds: ['current-user-id', 'recipient-id'],
        updatedAt: new Date().toISOString(),
      };
      const sentMessage = {
        id: 'msg-1',
        conversationId: 'conv-1',
        senderId: 'current-user-id',
        text: '{"ciphertext":"abc","nonce":"def","senderPublicKey":"ghi","version":"2.0"}',
        createdAt: new Date().toISOString(),
        status: 'sent' as const,
      };

      mockLocalMessaging.getConversation.mockResolvedValue(conversation);
      mockLocalMessaging.sendMessage.mockResolvedValue(sentMessage);
      (mockKeyService.getRecipientPublicKey as jest.Mock).mockResolvedValue('recipient-pub-key');
      (mockKeyService.getOrGenerateKeyPair as jest.Mock).mockResolvedValue({
        publicKey: 'sender-pub-key',
        privateKey: 'sender-priv-key',
      });
      mockEncryption.encryptMessage.mockResolvedValue({
        ciphertext: 'abc',
        nonce: 'def',
        senderPublicKey: 'sender-pub-key',
        recipientPublicKey: 'recipient-pub-key',
        version: '2.0',
      });

      const result = await messageService.sendMessage('conv-1', 'Hello');

      expect(mockEncryption.encryptMessage).toHaveBeenCalledWith(
        'Hello',
        'recipient-pub-key',
        'sender-priv-key'
      );
      expect(result.message.isEncrypted).toBe(true);
      // Caller receives plaintext, not ciphertext
      expect(result.message.text).toBe('Hello');
      expect(result.encryptionWarning).toBeUndefined();
    });

    it('should fall back to plaintext and set encryptionWarning when recipient key is missing', async () => {
      const conversation = {
        id: 'conv-1',
        name: 'Chat',
        isGroup: false,
        participantIds: ['current-user-id', 'recipient-id'],
        updatedAt: new Date().toISOString(),
      };
      const sentMessage = {
        id: 'msg-1',
        conversationId: 'conv-1',
        senderId: 'current-user-id',
        text: 'Hello',
        createdAt: new Date().toISOString(),
        status: 'sent' as const,
      };

      mockLocalMessaging.getConversation.mockResolvedValue(conversation);
      mockLocalMessaging.sendMessage.mockResolvedValue(sentMessage);
      // No recipient key published yet
      (mockKeyService.getRecipientPublicKey as jest.Mock).mockResolvedValue(null);
      (mockKeyService.getOrGenerateKeyPair as jest.Mock).mockResolvedValue({
        publicKey: 'sender-pub-key',
        privateKey: 'sender-priv-key',
      });

      const result = await messageService.sendMessage('conv-1', 'Hello');

      expect(mockEncryption.encryptMessage).not.toHaveBeenCalled();
      expect(result.message.isEncrypted).toBe(false);
      expect(result.encryptionWarning).toContain('plaintext');
    });

    it('should use getCurrentUserId() as senderId when not provided', async () => {
      const conversation = {
        id: 'conv-1',
        name: 'Chat',
        isGroup: false,
        participantIds: ['current-user-id', 'recipient-id'],
        updatedAt: new Date().toISOString(),
      };
      const sentMessage = {
        id: 'msg-1',
        conversationId: 'conv-1',
        senderId: 'current-user-id',
        text: 'Hello',
        createdAt: new Date().toISOString(),
        status: 'sent' as const,
      };

      mockLocalMessaging.getConversation.mockResolvedValue(conversation);
      mockLocalMessaging.sendMessage.mockResolvedValue(sentMessage);
      (mockKeyService.getRecipientPublicKey as jest.Mock).mockResolvedValue(null);
      (mockKeyService.getOrGenerateKeyPair as jest.Mock).mockResolvedValue(null);

      await messageService.sendMessage('conv-1', 'Hello');

      // sendMessage to the storage layer should be called with the current user ID
      expect(mockLocalMessaging.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        'Hello',
        'current-user-id',
        // mediaUrl — no attachment on this message
        undefined,
        // replyTo — not a reply
        undefined
      );
    });
  });

  describe('getFullConversationWithUser', () => {
    const CONV_OLD = 'aaaaaaaa-1111-4111-8111-111111111111';
    const CONV_NEW = 'bbbbbbbb-2222-4222-8222-222222222222';

    /** conversation_participants.select().eq().is().eq() -> rows */
    function mockSharedConversations(rows: any[]) {
      const eq2 = jest.fn().mockResolvedValue({ data: rows, error: null });
      const is = jest.fn().mockReturnValue({ eq: eq2 });
      const eq1 = jest.fn().mockReturnValue({ is });
      const select = jest.fn().mockReturnValue({ eq: eq1 });
      (supabase.from as jest.Mock).mockReturnValue({ select });
      return { select, eq1, is, eq2 };
    }

    it('loads every shared 1:1 conversation with two queries, not one per conversation', async () => {
      // A user pair can share dozens of conversations (one per bounty).
      // Opening the DM used to do three sequential lookups and then a
      // messages request per conversation before anything rendered.
      const { select, eq1, is, eq2 } = mockSharedConversations([
        { conversation_id: CONV_OLD, conversations: { id: CONV_OLD, is_group: false, updated_at: '2026-01-01T00:00:00Z', created_at: '2025-12-01T00:00:00Z', bounty_id: null } },
        { conversation_id: CONV_NEW, conversations: { id: CONV_NEW, is_group: false, updated_at: '2026-02-01T00:00:00Z', created_at: '2026-01-15T00:00:00Z', bounty_id: 'job-1' } },
      ]);
      mockSupabaseMessaging.fetchMessagesForConversations.mockResolvedValue([
        { id: 'm1', conversationId: CONV_OLD, senderId: 'other-user-id', text: 'first', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'm2', conversationId: CONV_NEW, senderId: 'current-user-id', text: 'latest', createdAt: '2026-02-01T00:00:00Z' },
      ] as any);

      const result = await messageService.getFullConversationWithUser('other-user-id');

      expect(supabase.from).toHaveBeenCalledTimes(1);
      expect(supabase.from).toHaveBeenCalledWith('conversation_participants');
      // Each thread's job comes in the same query (thread per job).
      expect(select).toHaveBeenCalledWith('conversation_id, conversations!inner(id, is_group, updated_at, created_at, bounty_id)');
      expect(eq1).toHaveBeenCalledWith('user_id', 'other-user-id');
      expect(is).toHaveBeenCalledWith('deleted_at', null);
      expect(eq2).toHaveBeenCalledWith('conversations.is_group', false);

      expect(mockSupabaseMessaging.fetchMessagesForConversations).toHaveBeenCalledTimes(1);
      expect(mockSupabaseMessaging.fetchMessagesForConversations).toHaveBeenCalledWith([CONV_NEW, CONV_OLD]);
      expect(mockSupabaseMessaging.fetchMessages).not.toHaveBeenCalled();

      expect(result?.realConversationId).toBe(CONV_NEW);
      expect(result?.backingConversationIds).toEqual([CONV_NEW, CONV_OLD]);
      expect(result?.messages.map(m => m.id)).toEqual(['m1', 'm2']);
      expect(result?.lastMessage).toBe('latest');
      // Which job each thread is about, so the combined view sends to a job's
      // thread rather than to realConversationId.
      expect(result?.threads).toEqual([
        { id: CONV_NEW, bountyId: 'job-1', createdAt: '2026-01-15T00:00:00Z' },
        { id: CONV_OLD, bountyId: null, createdAt: '2025-12-01T00:00:00Z' },
      ]);
    });

    it('returns null when the users share no 1:1 conversation', async () => {
      mockSharedConversations([]);

      const result = await messageService.getFullConversationWithUser('other-user-id');

      expect(result).toBeNull();
      expect(mockSupabaseMessaging.fetchMessagesForConversations).not.toHaveBeenCalled();
    });

    it('throws when the shared-conversation read fails, instead of reporting "none"', async () => {
      // null sends the route to the pair-only thread, which isn't tied to a
      // job; a failed read must not look like "no conversation yet".
      const eq2 = jest.fn().mockResolvedValue({ data: null, error: { message: 'timeout', code: '57014' } });
      const is = jest.fn().mockReturnValue({ eq: eq2 });
      const eq1 = jest.fn().mockReturnValue({ is });
      (supabase.from as jest.Mock).mockReturnValue({ select: jest.fn().mockReturnValue({ eq: eq1 }) });
      jest.spyOn(console, 'error').mockImplementationOnce(() => {});

      await expect(messageService.getFullConversationWithUser('other-user-id')).rejects.toEqual(
        expect.objectContaining({ code: '57014' })
      );
    });

    it('throws when the messages read fails', async () => {
      mockSharedConversations([
        { conversation_id: CONV_OLD, conversations: { id: CONV_OLD, is_group: false, updated_at: '2026-01-01T00:00:00Z', created_at: null, bounty_id: null } },
      ]);
      mockSupabaseMessaging.fetchMessagesForConversations.mockRejectedValueOnce(new Error('Network request failed'));
      jest.spyOn(console, 'error').mockImplementationOnce(() => {});

      await expect(messageService.getFullConversationWithUser('other-user-id')).rejects.toThrow(
        'Network request failed'
      );
    });
  });

  describe('processQueuedMessage', () => {
    const SUPABASE_CONV_ID = '11111111-2222-4333-8444-555555555555';

    it('sends a queued message for a real conversation to Supabase, not the device store', async () => {
      // Before, a message queued offline was "sent" into the on-device store
      // on reconnect: it looked delivered and the other person never got it.
      const stored = {
        id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        conversationId: SUPABASE_CONV_ID,
        senderId: 'current-user-id',
        text: 'sent while offline',
        createdAt: '2026-12-04T10:00:00Z',
        status: 'sent' as const,
      };
      mockSupabaseMessaging.sendMessage.mockResolvedValue(stored as any);

      const result = await messageService.processQueuedMessage(
        SUPABASE_CONV_ID,
        'sent while offline',
        'current-user-id',
        null,
        null,
        stored.id
      );

      expect(mockSupabaseMessaging.sendMessage).toHaveBeenCalledWith(
        SUPABASE_CONV_ID,
        'sent while offline',
        'current-user-id',
        null,
        null,
        { clientMessageId: stored.id }
      );
      expect(mockLocalMessaging.sendMessage).not.toHaveBeenCalled();
      // The client id makes the insert idempotent; no text-matching guess.
      expect(supabase.from).not.toHaveBeenCalled();
      expect(result.id).toBe(stored.id);
    });

    it('rethrows a failed Supabase send so the queue keeps the message', async () => {
      mockSupabaseMessaging.sendMessage.mockRejectedValue(new Error('Network request failed'));

      await expect(
        messageService.processQueuedMessage(SUPABASE_CONV_ID, 'hi', 'current-user-id', null, null, 'id-1')
      ).rejects.toThrow('Network request failed');
      expect(mockLocalMessaging.sendMessage).not.toHaveBeenCalled();
    });

    it('keeps device-only conversations in the local store', async () => {
      mockLocalMessaging.sendMessage.mockResolvedValue({ id: 'local-1' } as any);

      await messageService.processQueuedMessage('conv-local', 'hi', 'current-user-id');

      expect(mockLocalMessaging.sendMessage).toHaveBeenCalledWith(
        'conv-local',
        'hi',
        'current-user-id',
        undefined,
        undefined
      );
      expect(mockSupabaseMessaging.sendMessage).not.toHaveBeenCalled();
    });

    it('does not dedupe replies to different originals', async () => {
      const limit = jest.fn().mockResolvedValue({
        data: [
          {
            id: 'msg-existing',
            conversation_id: '11111111-2222-4333-8444-555555555555',
            sender_id: 'current-user-id',
            text: 'same text',
            media_url: 'https://cdn.example.com/a.jpg',
            reply_to: 'orig-1',
            created_at: '2026-09-18T00:00:00Z',
          },
        ],
      });
      const order = jest.fn().mockReturnValue({ limit });
      const gte = jest.fn().mockReturnValue({ order });
      const eqSender = jest.fn().mockReturnValue({ gte });
      const eqConversation = jest.fn().mockReturnValue({ eq: eqSender });
      const select = jest.fn().mockReturnValue({ eq: eqConversation });
      (supabase.from as jest.Mock).mockReturnValue({ select });

      const sent = {
        id: 'msg-new',
        conversationId: '11111111-2222-4333-8444-555555555555',
        senderId: 'current-user-id',
        text: 'same text',
        mediaUrl: 'https://cdn.example.com/a.jpg',
        replyTo: 'orig-2',
        createdAt: '2026-09-18T00:01:00Z',
        status: 'sent' as const,
      };
      mockSupabaseMessaging.sendMessage.mockResolvedValue(sent as any);

      // A legacy queue item (no client id) still goes through the
      // recent-identical-message guard first.
      const result = await messageService.processQueuedMessage(
        '11111111-2222-4333-8444-555555555555',
        'same text',
        'current-user-id',
        'https://cdn.example.com/a.jpg',
        'orig-2'
      );

      expect(mockSupabaseMessaging.sendMessage).toHaveBeenCalledWith(
        '11111111-2222-4333-8444-555555555555',
        'same text',
        'current-user-id',
        'https://cdn.example.com/a.jpg',
        'orig-2',
        { clientMessageId: undefined }
      );
      expect(mockLocalMessaging.sendMessage).not.toHaveBeenCalled();
      expect(result.replyTo).toBe('orig-2');
    });

    it('preserves replyTo when returning a deduped queued message', async () => {
      const limit = jest.fn().mockResolvedValue({
        data: [
          {
            id: 'msg-existing',
            conversation_id: '11111111-2222-4333-8444-555555555555',
            sender_id: 'current-user-id',
            text: 'same text',
            media_url: null,
            reply_to: 'orig-1',
            created_at: '2026-09-18T00:00:00Z',
          },
        ],
      });
      const order = jest.fn().mockReturnValue({ limit });
      const gte = jest.fn().mockReturnValue({ order });
      const eqSender = jest.fn().mockReturnValue({ gte });
      const eqConversation = jest.fn().mockReturnValue({ eq: eqSender });
      const select = jest.fn().mockReturnValue({ eq: eqConversation });
      (supabase.from as jest.Mock).mockReturnValue({ select });

      const result = await messageService.processQueuedMessage(
        '11111111-2222-4333-8444-555555555555',
        'same text',
        'current-user-id',
        null,
        'orig-1'
      );

      expect(result.id).toBe('msg-existing');
      expect(result.replyTo).toBe('orig-1');
    });
  });

  describe('getMessages', () => {
    const SUPABASE_CONV_ID = '11111111-2222-4333-8444-555555555555';

    it('reads Supabase conversations from Supabase, not the local store', async () => {
      // The merged 1:1 thread loads every past conversation through
      // getMessages; reading the local AsyncStorage store for a Supabase id
      // returned an empty history for all but the live thread.
      const remote = [
        {
          id: 'msg-remote',
          conversationId: SUPABASE_CONV_ID,
          senderId: 'other-user-id',
          text: 'from supabase',
          createdAt: new Date().toISOString(),
        },
      ];
      mockSupabaseMessaging.fetchMessages.mockResolvedValue(remote as any);
      mockLocalMessaging.getMessages.mockResolvedValue([]);

      const result = await messageService.getMessages(SUPABASE_CONV_ID);

      expect(mockSupabaseMessaging.fetchMessages).toHaveBeenCalledWith(SUPABASE_CONV_ID);
      expect(mockLocalMessaging.getMessages).not.toHaveBeenCalled();
      expect(result.map(m => m.id)).toEqual(['msg-remote']);
    });

    it('still reads local/non-UUID conversations from the local store', async () => {
      mockLocalMessaging.getMessages.mockResolvedValue([
        {
          id: 'msg-local',
          conversationId: 'conv-1',
          senderId: 'other-user-id',
          text: 'local',
          createdAt: new Date().toISOString(),
        },
      ] as any);

      const result = await messageService.getMessages('conv-1');

      expect(mockSupabaseMessaging.fetchMessages).not.toHaveBeenCalled();
      expect(result.map(m => m.id)).toEqual(['msg-local']);
    });

    it('should decrypt encrypted messages detected by payload shape', async () => {
      const encryptedPayload = JSON.stringify({
        ciphertext: 'abc',
        nonce: 'def',
        senderPublicKey: 'sender-pub',
        recipientPublicKey: 'my-pub',
        version: '2.0',
      });
      const messages = [
        {
          id: 'msg-1',
          conversationId: 'conv-1',
          senderId: 'other-user-id',
          text: encryptedPayload,
          createdAt: new Date().toISOString(),
        },
        {
          id: 'msg-2',
          conversationId: 'conv-1',
          senderId: 'other-user-id',
          text: 'Plain text message',
          createdAt: new Date().toISOString(),
        },
      ];

      mockLocalMessaging.getMessages.mockResolvedValue(messages as any);
      (mockKeyService.getOrGenerateKeyPair as jest.Mock).mockResolvedValue({
        publicKey: 'my-pub',
        privateKey: 'my-priv',
      });
      mockEncryption.decryptMessage.mockResolvedValue('Decrypted text');

      const result = await messageService.getMessages('conv-1');

      expect(result[0].text).toBe('Decrypted text');
      expect(result[0].isEncrypted).toBe(true);
      // Plain message should be unchanged
      expect(result[1].text).toBe('Plain text message');
    });

    it('should show placeholder when decryption fails', async () => {
      const encryptedPayload = JSON.stringify({
        ciphertext: 'bad-data',
        nonce: 'def',
        senderPublicKey: 'sender-pub',
        version: '2.0',
      });
      const messages = [
        {
          id: 'msg-1',
          conversationId: 'conv-1',
          senderId: 'other-user-id',
          text: encryptedPayload,
          createdAt: new Date().toISOString(),
        },
      ];

      mockLocalMessaging.getMessages.mockResolvedValue(messages as any);
      (mockKeyService.getOrGenerateKeyPair as jest.Mock).mockResolvedValue({
        publicKey: 'my-pub',
        privateKey: 'my-priv',
      });
      mockEncryption.decryptMessage.mockRejectedValue(new Error('Decryption failed'));

      const result = await messageService.getMessages('conv-1');

      expect(result[0].text).toBe('[Encrypted message]');
      expect(result[0].isEncrypted).toBe(true);
    });

    it('should use recipientPublicKey (not senderPublicKey) when decrypting own sent messages', async () => {
      const encryptedPayload = JSON.stringify({
        ciphertext: 'abc',
        nonce: 'def',
        senderPublicKey: 'my-pub', // current user is sender
        recipientPublicKey: 'recipient-pub', // peer key needed for own-message decryption
        version: '2.0',
      });
      const messages = [
        {
          id: 'msg-1',
          conversationId: 'conv-1',
          senderId: 'current-user-id', // same as getCurrentUserId()
          text: encryptedPayload,
          createdAt: new Date().toISOString(),
        },
      ];

      mockLocalMessaging.getMessages.mockResolvedValue(messages as any);
      (mockKeyService.getOrGenerateKeyPair as jest.Mock).mockResolvedValue({
        publicKey: 'my-pub',
        privateKey: 'my-priv',
      });
      mockEncryption.decryptMessage.mockResolvedValue('My sent message');

      await messageService.getMessages('conv-1');

      // decryptMessage should be called with recipientPublicKey as senderPublicKey
      expect(mockEncryption.decryptMessage).toHaveBeenCalledWith(
        expect.objectContaining({ senderPublicKey: 'recipient-pub' }),
        'my-priv'
      );
    });
  });
});
