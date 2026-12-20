/**
 * Both chat screens mark what they show as read (#1193), so it happens however
 * the chat was opened. `ChatDetailScreen` is what a push, the bell and a job's
 * own thread open; nothing marked it read before.
 */
import React from 'react';
import { render, waitFor } from '@testing-library/react-native';

const JOB = '11111111-1111-4111-8111-111111111111';
const OLD_JOB = '22222222-2222-4222-8222-222222222222';
const mockMarkAsRead = jest.fn((..._args: unknown[]) => Promise.resolve());
let mockMessages: any[] = [];

jest.mock('../../hooks/useMessages', () => ({
  useMessages: () => ({
    messages: mockMessages, loading: false, error: null,
    sendMessage: jest.fn(), retryMessage: jest.fn(), pinMessage: jest.fn(), unpinMessage: jest.fn(), copyMessage: jest.fn(),
  }),
}));
jest.mock('../../hooks/useNormalizedProfile', () => ({
  useNormalizedProfile: () => ({ profile: null, loading: false, error: null, refresh: jest.fn() }),
}));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('expo-image', () => ({ Image: 'Image' }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'me' }));
jest.mock('../../hooks/useSocketStub', () => ({ useTypingIndicator: () => ({ current: new Set() }) }));
jest.mock('../../hooks/use-attachment-upload', () => ({
  useAttachmentUpload: () => ({ pickAttachment: jest.fn(), isPicking: false, isUploading: false }),
}));
jest.mock('../../lib/services/blocking-service', () => ({ blockingService: {} }));
jest.mock('../../lib/services/supabase-messaging', () => ({
  generateInitials: () => 'AB',
  markAsRead: (...args: unknown[]) => mockMarkAsRead(...args),
}));
jest.mock('../../lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('../../components/ui/keyboard-avoiding', () => ({ KeyboardAvoidingScreen: ({ children }: any) => children }));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));
jest.mock('../../components/EmojiPicker', () => ({ EmojiPicker: () => null }));
jest.mock('../../components/PinnedMessageHeader', () => ({ PinnedMessageHeader: () => null }));
jest.mock('../../components/MessageBubble', () => ({ MessageBubble: () => null }));
jest.mock('../../components/MessageActions', () => ({ MessageActions: () => null }));
jest.mock('../../components/ReportModal', () => ({ ReportModal: () => null }));

import { ChatDetailScreen } from '../../app/tabs/chat-detail-screen';
import { FullChatDetailScreen } from '../../app/tabs/full-chat-detail-screen';

const message = (id: string, senderId: string, conversationId: string) => ({
  id, conversationId, senderId, text: 'Hi', messageType: 'text', createdAt: '2026-12-16T10:00:00Z', status: 'sent',
});

beforeEach(() => {
  mockMarkAsRead.mockClear();
  mockMessages = [];
});

it('a chat opened from a push, the bell or a job page is marked read', async () => {
  mockMessages = [message('m1', 'them', JOB)];
  render(
    <ChatDetailScreen conversation={{ id: JOB, isGroup: false, name: 'x', participantIds: ['me', 'them'] } as any} headerTitle="ana" />
  );
  await waitFor(() => expect(mockMarkAsRead).toHaveBeenCalledWith(JOB, 'me'));
  expect(mockMarkAsRead).toHaveBeenCalledTimes(1);
});

it('the merged thread marks each chat it shows, including one only its history holds', async () => {
  mockMessages = [message('m2', 'them', JOB)];
  render(
    <FullChatDetailScreen
      conversation={{
        id: 'full', realConversationId: JOB, backingConversationIds: [JOB, OLD_JOB], name: 'Ana', isGroup: false,
        participantIds: ['me', 'them'], messages: [message('m1', 'them', OLD_JOB)],
      } as any}
    />
  );
  await waitFor(() => expect(mockMarkAsRead).toHaveBeenCalledTimes(2));
  expect(mockMarkAsRead.mock.calls).toEqual(expect.arrayContaining([[JOB, 'me'], [OLD_JOB, 'me']]));
});

it('an empty chat writes nothing', () => {
  render(
    <ChatDetailScreen conversation={{ id: JOB, isGroup: false, name: 'x', participantIds: ['me', 'them'] } as any} headerTitle="ana" />
  );
  expect(mockMarkAsRead).not.toHaveBeenCalled();
});
