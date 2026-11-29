/**
 * Whole-Job Test E2E-13: Hal saw his OWN name as the chat title.
 *
 * useNormalizedProfile(undefined) treats a missing id as "the signed-in user"
 * and returns their own profile. ChatDetailScreen asked it for the other
 * participant, and when there wasn't one yet (auth still loading, or a job
 * thread whose counterpart hadn't loaded, which has only the viewer in
 * participantIds) the header showed the viewer's own username.
 *
 * The mock below behaves like the real hook in that respect, so these tests
 * fail on the old screen.
 */
import React from 'react';
import { render } from '@testing-library/react-native';
import * as RN from 'react-native';

const SELF = { id: 'hal', username: 'hal_himself' };
const ANA = { id: 'ana', username: 'ana_helps' };
let mockProfiles: Record<string, { id: string; username: string } | undefined> = {};
let mockLoading = false;

jest.mock('../../hooks/useNormalizedProfile', () => ({
  // Like the real hook: no id means "the signed-in user's own profile".
  useNormalizedProfile: (userId?: string) => ({
    profile: userId ? mockProfiles[userId] ?? null : SELF,
    loading: mockLoading,
    error: null,
    refresh: jest.fn(),
  }),
}));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('expo-image', () => ({ Image: 'Image' }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../hooks/useMessages', () => ({
  useMessages: () => ({
    messages: [], loading: false, error: null,
    sendMessage: jest.fn(), retryMessage: jest.fn(), pinMessage: jest.fn(),
    unpinMessage: jest.fn(), copyMessage: jest.fn(),
  }),
}));
jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'hal' }));
jest.mock('../../hooks/useSocketStub', () => ({ useTypingIndicator: () => ({ current: new Set() }) }));
jest.mock('../../hooks/use-attachment-upload', () => ({
  useAttachmentUpload: () => ({ pickAttachment: jest.fn(), isPicking: false, isUploading: false }),
}));
jest.mock('../../lib/services/blocking-service', () => ({ blockingService: {} }));
jest.mock('../../lib/services/supabase-messaging', () => ({ generateInitials: () => 'AB' }));
jest.mock('../../lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('../../components/ui/keyboard-avoiding', () => ({
  KeyboardAvoidingScreen: ({ children }: any) => children,
}));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));
jest.mock('../../components/EmojiPicker', () => ({ EmojiPicker: () => null }));
jest.mock('../../components/PinnedMessageHeader', () => ({ PinnedMessageHeader: () => null }));
jest.mock('../../components/MessageBubble', () => ({ MessageBubble: () => null }));
jest.mock('../../components/MessageActions', () => ({ MessageActions: () => null }));
jest.mock('../../components/ReportModal', () => ({ ReportModal: () => null }));

import { ChatDetailScreen, resolveChatHeaderName } from '../../app/tabs/chat-detail-screen';

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- the ES namespace is read-only
  require('react-native').FlatList = React.forwardRef(function FlatListStub({ ListHeaderComponent }: any, ref) {
    React.useImperativeHandle(ref, () => ({ scrollToOffset: jest.fn(), scrollToEnd: jest.fn(), scrollToIndex: jest.fn() }));
    return <RN.View>{ListHeaderComponent}</RN.View>;
  });
});

beforeEach(() => {
  mockProfiles = { ana: ANA };
  mockLoading = false;
});

function chat(participantIds: string[], name = 'Your bounty', extra: Record<string, unknown> = {}) {
  return render(
    <ChatDetailScreen conversation={{ id: 'c1', isGroup: false, name, participantIds, messages: [] } as any} {...extra} />
  );
}

describe('chat header name', () => {
  it("a conversation listing only the viewer never shows the viewer's own name, nor loads forever", () => {
    // The job thread's placeholder conversation passes headerTitle (next
    // tests). Without it (the Messages routes), a viewer-only list means the
    // other person deleted the chat on their side (#1032 review).
    const ui = chat(['hal']);
    expect(ui.queryByText('hal_himself')).toBeNull();
    expect(ui.queryByText('Your bounty')).toBeNull();
    expect(ui.queryByTestId('chat-header-name-loading')).toBeNull();
    expect(ui.getByText('Unknown person')).toBeTruthy();
  });

  it('the other person deleted the chat: the conversation keeps its own name', () => {
    const ui = chat(['hal'], 'ana_from_list');
    expect(ui.queryByTestId('chat-header-name-loading')).toBeNull();
    expect(ui.getByText('ana_from_list')).toBeTruthy();
  });

  it('names the other participant from their own profile', () => {
    const ui = chat(['hal', 'ana'], 'Unknown');
    expect(ui.getByText('ana_helps')).toBeTruthy();
    expect(ui.queryByText('hal_himself')).toBeNull();
  });

  it('a caller that knows the name passes it; null shows loading, never a guess', () => {
    expect(chat(['hal'], 'x', { headerTitle: 'ana_helps' }).getByText('ana_helps')).toBeTruthy();
    const loading = chat(['hal'], 'x', { headerTitle: null });
    expect(loading.getByTestId('chat-header-name-loading')).toBeTruthy();
    expect(loading.queryByText('hal_himself')).toBeNull();
  });

  it('a profile that belongs to someone else is never used', () => {
    mockProfiles = { ana: SELF as any };
    const ui = chat(['hal', 'ana'], 'ana_from_list');
    expect(ui.queryByText('hal_himself')).toBeNull();
    expect(ui.getByText('ana_from_list')).toBeTruthy();
  });
});

describe('resolveChatHeaderName', () => {
  const base = { isGroup: false, conversationName: 'ana_from_list', otherUserId: 'ana', profileUsername: null, profileLoading: false };
  it('waits while the other person is unknown or loading', () => {
    expect(resolveChatHeaderName({ ...base, otherUserId: null })).toBeNull();
    expect(resolveChatHeaderName({ ...base, profileLoading: true })).toBeNull();
    expect(resolveChatHeaderName({ ...base, profileLoading: true, viewerKnown: true })).toBeNull();
  });
  it('with the viewer known and nobody else listed, names the conversation instead of waiting', () => {
    expect(resolveChatHeaderName({ ...base, otherUserId: null, viewerKnown: true })).toBe('ana_from_list');
    expect(resolveChatHeaderName({ ...base, otherUserId: null, viewerKnown: true, conversationName: 'Unknown' })).toBe('Unknown person');
  });
  it('never shows a placeholder as a name', () => {
    for (const placeholder of ['Unknown', 'Your bounty', 'Your job', '']) {
      expect(resolveChatHeaderName({ ...base, conversationName: placeholder })).toBe('Unknown person');
    }
  });
  it('prefers the profile, then the conversation name', () => {
    expect(resolveChatHeaderName({ ...base, profileUsername: 'ana_helps' })).toBe('ana_helps');
    expect(resolveChatHeaderName(base)).toBe('ana_from_list');
  });
});
