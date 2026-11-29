/**
 * The server writes its own messages into the job's conversation
 * (message_type 'system', migration 20261009000000_bounty_thread_event_cards):
 *
 *   event_type  text                              the timeline card for the same moment
 *   applied     "Applied to this bounty."         'applied' (from the bounty_requests row)
 *   accepted    "Accepted the application."       'hired'   (bounty.accepted_by + the accepted request)
 *   submitted   "Submitted the work for review."  'work_submitted' (the completion_submissions row)
 *   payout      "Released the payment."           'paid'    (the completed job + the release state)
 *
 * Every one repeats a card, so the job chat doesn't draw them, decided by
 * message_type (isServerMessage), never by matching text. The app's hire
 * welcome is a 'text' message and is still drawn.
 */
import React from 'react';
import { render } from '@testing-library/react-native';
import * as RN from 'react-native';
import { isPersonMessage, isServerMessage } from '../../lib/utils/hired-phase';
import { buildHireWelcomeMessage } from '../../lib/messaging/hire-welcome';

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
jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'poster-1' }));
jest.mock('../../hooks/useSocketStub', () => ({ useTypingIndicator: () => ({ current: new Set() }) }));
jest.mock('../../hooks/use-attachment-upload', () => ({
  useAttachmentUpload: () => ({ pickAttachment: jest.fn(), isPicking: false, isUploading: false }),
}));
jest.mock('../../lib/services/blocking-service', () => ({ blockingService: {} }));
jest.mock('../../lib/services/supabase-messaging', () => ({ generateInitials: () => 'AB' }));
jest.mock('../../lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('../../components/ui/keyboard-avoiding', () => ({ KeyboardAvoidingScreen: ({ children }: any) => children }));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));
jest.mock('../../components/EmojiPicker', () => ({ EmojiPicker: () => null }));
jest.mock('../../components/PinnedMessageHeader', () => ({ PinnedMessageHeader: () => null }));
jest.mock('../../components/MessageBubble', () => ({
  MessageBubble: ({ text }: any) => {
    const { Text } = require('react-native');
    return <Text testID="bubble">{text}</Text>;
  },
}));
jest.mock('../../components/MessageActions', () => ({ MessageActions: () => null }));
jest.mock('../../components/ReportModal', () => ({ ReportModal: () => null }));

import { ChatDetailScreen } from '../../app/tabs/chat-detail-screen';

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- the ES namespace is read-only
  require('react-native').FlatList = React.forwardRef(function FlatListStub({ data, renderItem }: any, ref) {
    React.useImperativeHandle(ref, () => ({ scrollToOffset: jest.fn(), scrollToEnd: jest.fn(), scrollToIndex: jest.fn() }));
    return <RN.View>{data.map((item: any, index: number) => <React.Fragment key={item.id}>{renderItem({ item, index })}</React.Fragment>)}</RN.View>;
  });
});

const at = (m: number) => new Date(Date.UTC(2026, 10, 25, 10, m)).toISOString();
const msg = (id: string, senderId: string, text: string, messageType: string | null, m: number) => ({
  id, conversationId: 'conv', senderId, text, messageType, createdAt: at(m), status: 'sent',
});
const SERVER = [
  msg('s1', 'helper-1', 'Applied to this bounty.', 'system', 1),
  msg('s2', 'poster-1', 'Accepted the application.', 'system', 2),
  msg('s3', 'helper-1', 'Submitted the work for review.', 'system', 6),
  msg('s4', 'poster-1', 'Released the payment.', 'system', 8),
];
const PEOPLE = [
  msg('w', 'poster-1', buildHireWelcomeMessage('Fix the fence'), 'text', 3),
  msg('t1', 'helper-1', 'Saturday at 9?', 'text', 4),
  msg('t2', 'poster-1', 'Perfect', null, 5),
  msg('p1', 'helper-1', '', 'image', 7),
];

function bubbles(hideServerMessages: boolean, viewer: 'poster' | 'hunter') {
  mockMessages = [...SERVER, ...PEOPLE];
  const ui = render(
    <ChatDetailScreen
      conversation={{ id: 'conv', isGroup: false, name: 'x', participantIds: ['poster-1', 'helper-1'] } as any}
      headerTitle={viewer === 'poster' ? 'ana' : 'lee'}
      hideServerMessages={hideServerMessages}
    />
  );
  return ui.queryAllByTestId('bubble').map((b) => String(b.props.children ?? ''));
}

describe.each(['poster', 'hunter'] as const)('job chat, %s side', (viewer) => {
  it('no system-type message is drawn as a bubble', () => {
    const shown = bubbles(true, viewer);
    for (const s of SERVER) expect(shown).not.toContain(s.text);
    // People's messages, photos and the hire welcome all still show (newest first: the list is inverted).
    expect(shown).toEqual(['', 'Perfect', 'Saturday at 9?', PEOPLE[0].text]);
  });
});

it('outside the job chat (the prop unset), messages are drawn as before', () => {
  expect(bubbles(false, 'poster')).toHaveLength(SERVER.length + PEOPLE.length);
});

describe('isServerMessage', () => {
  it('is decided by message_type alone, never by the text', () => {
    expect(isServerMessage({ messageType: 'system' })).toBe(true);
    expect(isServerMessage({ messageType: 'text' })).toBe(false);
    expect(isServerMessage({ messageType: 'image' })).toBe(false);
    expect(isServerMessage({ messageType: 'file' })).toBe(false);
    expect(isServerMessage({ messageType: null })).toBe(false); // the column's default is 'text'
    // A person typing the same words is still a person.
    expect(isServerMessage({ messageType: 'text', text: 'Applied to this bounty.' } as any)).toBe(false);
  });

  it('isPersonMessage still also drops the hire welcome (its existing rule)', () => {
    expect(isPersonMessage({ messageType: 'text', text: buildHireWelcomeMessage('x') })).toBe(false);
    expect(isServerMessage({ messageType: 'text' })).toBe(false);
  });
});
