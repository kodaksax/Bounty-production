/**
 * The combined Chat view (every thread with one person) sends to the job a
 * message is about, never to "whichever thread was updated last"
 * (Whole-Job Test 2026-11-24: Ray's "fixed the tap" landed in the
 * dry-cleaning job's thread). Live jobs = hired, not finished or cancelled.
 *   0 live → the most recent job's thread, shown as "About: [job]"
 *   1 live → its thread, shown as "About: [job]"
 *   2+ live → the first send asks "Which job is this about?", keeping the text;
 *             the choice sticks for the visit; the chip changes it.
 */
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import * as RN from 'react-native';
import type { FullConversation, Message } from '../../lib/types';
import type { JobChatThread, PlainChatThread } from '../../lib/messaging/job-chat-target';

const mockSend = jest.fn();
let mockMessages: Message[] = [];
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('expo-image', () => ({ Image: 'Image' }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
// Records which conversation each send went to.
jest.mock('../../hooks/useMessages', () => ({
  useMessages: (conversationId: string) => ({
    messages: mockMessages,
    loading: false,
    error: null,
    sendMessage: (...a: unknown[]) => mockSend(conversationId, ...a),
    retryMessage: jest.fn(),
    pinMessage: jest.fn(),
    unpinMessage: jest.fn(),
    copyMessage: jest.fn(),
  }),
}));
jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'ray' }));
jest.mock('../../hooks/useNormalizedProfile', () => ({ useNormalizedProfile: () => ({ profile: null }) }));
jest.mock('../../hooks/useSocketStub', () => ({ useTypingIndicator: () => ({ current: new Set() }) }));
jest.mock('../../hooks/use-attachment-upload', () => ({
  useAttachmentUpload: () => ({ pickAttachment: jest.fn(), isPicking: false, isUploading: false }),
}));
jest.mock('../../lib/services/blocking-service', () => ({ blockingService: {} }));
jest.mock('../../lib/services/supabase-messaging', () => ({ generateInitials: () => 'LE' }));
jest.mock('../../lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('../../components/ui/keyboard-avoiding', () => ({
  KeyboardAvoidingScreen: ({ children }: any) => children,
}));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));
jest.mock('../../components/EmojiPicker', () => ({ EmojiPicker: () => null }));
jest.mock('../../components/PinnedMessageHeader', () => ({ PinnedMessageHeader: () => null }));
jest.mock('../../components/MessageBubble', () => ({
  MessageBubble: ({ text }: any) => {
    const { Text } = require('react-native');
    return <Text>{text}</Text>;
  },
}));
jest.mock('../../components/MessageActions', () => ({ MessageActions: () => null }));
jest.mock('../../components/ReportModal', () => ({ ReportModal: () => null }));

import { FullChatDetailScreen } from '../../app/tabs/full-chat-detail-screen';

const TAP: JobChatThread = { conversationId: 'tap-thread', bountyId: 'tap', title: 'Fix a dripping kitchen tap', live: true, jobCreatedAt: '2026-11-24T10:00:00Z' };
const DRY: JobChatThread = { conversationId: 'dry-thread', bountyId: 'dry', title: 'Pick up my dry cleaning', live: true, jobCreatedAt: '2026-11-24T11:00:00Z' };
const RAKE: JobChatThread = { conversationId: 'rake-thread', bountyId: 'rake', title: 'Rake leaves', live: false, jobCreatedAt: '2026-10-01T10:00:00Z' };

// The newest activity is in the dry-cleaning thread: the old code sent there.
const conversation: FullConversation = {
  id: 'full-ray-lee',
  realConversationId: 'dry-thread',
  backingConversationIds: ['dry-thread', 'tap-thread', 'rake-thread'],
  name: 'Lee',
  isGroup: false,
  participantIds: ['ray', 'lee'],
  messages: [],
};

beforeAll(() => {
  // Materialize the FlatList's rows and header (the shared native mock is a host FlatList).
  require('react-native').FlatList = React.forwardRef(function FlatListStandIn({ data, renderItem, ListHeaderComponent }: any, ref) {
    React.useImperativeHandle(ref, () => ({ scrollToOffset: jest.fn(), scrollToEnd: jest.fn(), scrollToIndex: jest.fn() }));
    return (
      <RN.View>
        {typeof ListHeaderComponent === 'function' ? <ListHeaderComponent /> : ListHeaderComponent}
        {data.map((item: any, index: number) => (
          <React.Fragment key={item.id}>{renderItem({ item, index })}</React.Fragment>
        ))}
      </RN.View>
    );
  });
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockMessages = [];
  mockSend.mockResolvedValue(true);
});
afterEach(() => jest.useRealTimers());

function renderChat(jobThreads: JobChatThread[], plainThreads: PlainChatThread[] = [], messages: Message[] = []) {
  return render(
    <FullChatDetailScreen conversation={{ ...conversation, messages }} jobThreads={jobThreads} plainThreads={plainThreads} />
  );
}

async function typeAndSend(ui: ReturnType<typeof render>, text: string) {
  fireEvent.changeText(ui.getByLabelText('Message input field'), text);
  await act(async () => {
    fireEvent.press(ui.getByLabelText('Send message'));
  });
}

describe('2+ live jobs', () => {
  it('asks "Which job is this about?" on the first send, keeping the text and sending nothing', async () => {
    const ui = renderChat([TAP, DRY, RAKE]);
    expect(ui.getByText('Choose which job this is about')).toBeTruthy();
    await typeAndSend(ui, 'I fixed the tap');
    expect(ui.getByText('Which job is this about?')).toBeTruthy();
    expect(mockSend).not.toHaveBeenCalled();
    expect(ui.getByLabelText('Message input field').props.value).toBe('I fixed the tap');
    // Each live job is a button; the finished one isn't offered.
    expect(ui.getByTestId('chat-job-option-tap')).toBeTruthy();
    expect(ui.getByTestId('chat-job-option-dry')).toBeTruthy();
    expect(ui.queryByTestId('chat-job-option-rake')).toBeNull();
  });

  it('picking a job sends to that job’s thread, not the most recently updated one', async () => {
    const ui = renderChat([TAP, DRY]);
    await typeAndSend(ui, 'I fixed the tap');
    await act(async () => {
      fireEvent.press(ui.getByTestId('chat-job-option-tap'));
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith('tap-thread', 'I fixed the tap', null, null);
    expect(ui.getByLabelText('Message input field').props.value).toBe('');
  });

  it('the choice sticks for the visit; the chip changes it', async () => {
    const ui = renderChat([TAP, DRY]);
    await typeAndSend(ui, 'I fixed the tap');
    await act(async () => {
      fireEvent.press(ui.getByTestId('chat-job-option-tap'));
    });
    expect(ui.getByText('About: Fix a dripping kitchen tap')).toBeTruthy();
    await typeAndSend(ui, 'Washer replaced too');
    expect(ui.queryByText('Which job is this about?')).toBeNull();
    expect(mockSend).toHaveBeenLastCalledWith('tap-thread', 'Washer replaced too', null, null);

    fireEvent.press(ui.getByTestId('chat-job-chip'));
    await act(async () => {
      fireEvent.press(ui.getByTestId('chat-job-option-dry'));
    });
    // Changing the job from the chip sends nothing by itself.
    expect(mockSend).toHaveBeenCalledTimes(2);
    await typeAndSend(ui, 'Dry cleaning picked up');
    expect(mockSend).toHaveBeenLastCalledWith('dry-thread', 'Dry cleaning picked up', null, null);
  });

  it('"Not now" closes the question, sends nothing and keeps the text', async () => {
    const ui = renderChat([TAP, DRY]);
    await typeAndSend(ui, 'Running late');
    fireEvent.press(ui.getByText('Not now'));
    expect(ui.queryByText('Which job is this about?')).toBeNull();
    expect(mockSend).not.toHaveBeenCalled();
    expect(ui.getByLabelText('Message input field').props.value).toBe('Running late');
  });
});

describe('1 live job', () => {
  it('sends to its thread and says so', async () => {
    const ui = renderChat([DRY, { ...TAP, live: false }]);
    expect(ui.getByText('About: Pick up my dry cleaning')).toBeTruthy();
    await typeAndSend(ui, 'On my way');
    expect(mockSend).toHaveBeenCalledWith('dry-thread', 'On my way', null, null);
  });

  it('sends to the live job even when another job’s thread changed last', async () => {
    const ui = renderChat([TAP, { ...DRY, live: false }]);
    await typeAndSend(ui, 'I fixed the tap');
    expect(mockSend).toHaveBeenCalledWith('tap-thread', 'I fixed the tap', null, null);
  });
});

describe('0 live jobs', () => {
  it('sends to the most recent job’s thread and says so', async () => {
    const ui = renderChat([RAKE, { ...TAP, live: false }]);
    expect(ui.getByText('About: Fix a dripping kitchen tap')).toBeTruthy();
    await typeAndSend(ui, 'Thanks again!');
    expect(mockSend).toHaveBeenCalledWith('tap-thread', 'Thanks again!', null, null);
  });
});

describe('no jobs at all', () => {
  it('sends to their oldest direct conversation, with no job named', async () => {
    const ui = renderChat([], [
      { conversationId: 'dry-thread', createdAt: '2026-11-20T00:00:00Z' },
      { conversationId: 'first-dm', createdAt: '2026-01-01T00:00:00Z' },
    ]);
    expect(ui.queryByTestId('chat-job-chip')).toBeNull();
    await typeAndSend(ui, 'Hello');
    expect(mockSend).toHaveBeenCalledWith('first-dm', 'Hello', null, null);
  });
});

describe('"About:" labels', () => {
  it('label the first message and each change of job', () => {
    const m = (id: string, conversationId: string, createdAt: string): Message => ({
      id,
      conversationId,
      createdAt,
      senderId: 'ray',
      text: `msg ${id}`,
    });
    const ui = renderChat(
      [TAP, DRY],
      [{ conversationId: 'first-dm', createdAt: '2026-01-01T00:00:00Z' }],
      [
        m('1', 'dry-thread', '2026-11-24T11:00:00Z'),
        m('2', 'dry-thread', '2026-11-24T11:05:00Z'),
        m('3', 'tap-thread', '2026-11-25T00:51:00Z'),
        m('4', 'first-dm', '2026-11-25T01:00:00Z'),
      ]
    );
    const labels = ui.getAllByTestId('chat-job-label').map((l) => (l.children[0] as any).props.children);
    // Newest first on screen (the list is inverted).
    expect(labels).toEqual(['Other messages', 'About: Fix a dripping kitchen tap', 'About: Pick up my dry cleaning']);
  });

  // #1217: one job, already named by the composer chip, needs no label too.
  it('a thread about one job, named by the chip, draws no label above the messages', () => {
    const ui = renderChat([TAP], [], [
      { id: '1', conversationId: 'tap-thread', createdAt: '2026-11-24T11:00:00Z', senderId: 'ray', text: 'On my way' },
    ]);
    expect(ui.getByTestId('chat-job-chip')).toBeTruthy();
    expect(ui.queryByTestId('chat-job-label')).toBeNull();
  });

  it('keeps the label when the chip names no job', () => {
    const ui = renderChat([RAKE], [{ conversationId: 'first-dm', createdAt: '2026-01-01T00:00:00Z' }], [
      { id: '1', conversationId: 'first-dm', createdAt: '2026-11-24T11:00:00Z', senderId: 'ray', text: 'Hi' },
      { id: '2', conversationId: 'rake-thread', createdAt: '2026-11-24T12:00:00Z', senderId: 'ray', text: 'Done' },
    ]);
    expect(ui.getAllByTestId('chat-job-label')).toHaveLength(2);
  });
});

describe('server events (#1217)', () => {
  it('are drawn as a centred line, not as a bubble in the person\'s name', () => {
    const ui = renderChat([TAP], [], [
      { id: '1', conversationId: 'tap-thread', createdAt: '2026-11-24T11:00:00Z', senderId: 'lee', text: 'Applied to this bounty.', messageType: 'system' },
      { id: '2', conversationId: 'tap-thread', createdAt: '2026-11-24T11:05:00Z', senderId: 'lee', text: 'Can do Tuesday' },
    ]);
    const events = ui.getAllByTestId('chat-server-event');
    expect(events).toHaveLength(1);
    expect(ui.getByText('Applied to this bounty.')).toBeTruthy();
    expect(ui.getByText('Can do Tuesday')).toBeTruthy();
  });
});
