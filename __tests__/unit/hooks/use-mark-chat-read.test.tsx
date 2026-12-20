/**
 * A chat marks itself read while it is on screen (#1193).
 *
 * Only the Messages list and the merged thread used to, once, as they opened.
 * A chat opened from a push, the bell or a job page stayed unread after it was
 * read and answered, and so did a message that arrived while it was open.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { AppState } from 'react-native';

const mockMarkAsRead = jest.fn();
let mockFocused = true;

jest.mock('../../../lib/services/supabase-messaging', () => ({
  markAsRead: (...args: unknown[]) => mockMarkAsRead(...args),
}));
jest.mock('../../../hooks/useRouteFocus', () => ({ useIsScreenFocused: () => mockFocused }));

import { newestFromOthers, useMarkChatRead } from '../../../hooks/useMarkChatRead';

const JOB = '11111111-1111-4111-8111-111111111111';
const OLD_JOB = '22222222-2222-4222-8222-222222222222';
const ME = 'me';

type Msg = { id: string; senderId: string; conversationId?: string };
const from = (senderId: string, id: string, conversationId?: string): Msg => ({ id, senderId, conversationId });

interface Props {
  messages: Msg[];
  userId?: string | null;
  conversationId?: string;
}
const open = (initialProps: Props) =>
  renderHook(
    ({ messages, userId = ME, conversationId = JOB }: Props) => useMarkChatRead({ conversationId, messages, userId }),
    { initialProps }
  );

/** The AppState listener the hook registered, as the phone would call it. */
function appBecomes(state: 'active' | 'background') {
  const calls = (AppState.addEventListener as jest.Mock).mock.calls;
  act(() => calls.forEach(([, listener]) => listener(state)));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFocused = true;
  mockMarkAsRead.mockResolvedValue(undefined);
});

describe('useMarkChatRead', () => {
  it('marks the chat read once its messages are on screen, and not again on a re-render', () => {
    const messages = [from('them', 'm1'), from(ME, 'm2')];
    const view = open({ messages });
    expect(mockMarkAsRead).toHaveBeenCalledTimes(1);
    expect(mockMarkAsRead).toHaveBeenCalledWith(JOB, ME);

    view.rerender({ messages: [...messages] });
    view.rerender({ messages: [...messages, from(ME, 'm3')] }); // my own message is not news
    expect(mockMarkAsRead).toHaveBeenCalledTimes(1);
  });

  it('marks it again when a message arrives while the chat is open', () => {
    const view = open({ messages: [from('them', 'm1')] });
    view.rerender({ messages: [from('them', 'm1'), from('them', 'm2')] });
    expect(mockMarkAsRead).toHaveBeenCalledTimes(2);
  });

  it('writes nothing while loading, when only I have written, or before sign-in is known', () => {
    open({ messages: [] });
    open({ messages: [from(ME, 'm1')] });
    open({ messages: [from('them', 'm1')], userId: null });
    expect(mockMarkAsRead).not.toHaveBeenCalled();
  });

  it('in a thread that merges several chats, marks each one with something to read', () => {
    open({
      messages: [from('them', 'a1', OLD_JOB), from('them', 'b1', JOB), from(ME, 'b2', JOB)],
      conversationId: JOB,
    });
    expect(mockMarkAsRead.mock.calls).toEqual(expect.arrayContaining([[OLD_JOB, ME], [JOB, ME]]));
    expect(mockMarkAsRead).toHaveBeenCalledTimes(2);
  });

  it('a message that arrives under another screen is not read until the person is back on the chat', () => {
    const view = open({ messages: [from('them', 'm1')] });
    mockFocused = false;
    view.rerender({ messages: [from('them', 'm1'), from('them', 'm2')] });
    expect(mockMarkAsRead).toHaveBeenCalledTimes(1);
    mockFocused = true;
    view.rerender({ messages: [from('them', 'm1'), from('them', 'm2')] });
    expect(mockMarkAsRead).toHaveBeenCalledTimes(2);
  });

  it('a message that arrives while the app is in the background is read on return', () => {
    const view = open({ messages: [from('them', 'm1')] });
    appBecomes('background');
    view.rerender({ messages: [from('them', 'm1'), from('them', 'm2')] });
    expect(mockMarkAsRead).toHaveBeenCalledTimes(1);
    appBecomes('active');
    expect(mockMarkAsRead).toHaveBeenCalledTimes(2);
  });

  it('tries again after a save that failed', async () => {
    mockMarkAsRead.mockRejectedValueOnce(new Error('offline'));
    const view = open({ messages: [from('them', 'm1')] });
    await waitFor(() => expect(mockMarkAsRead).toHaveBeenCalledTimes(1));
    await act(async () => {});
    view.rerender({ messages: [from('them', 'm1')] });
    await waitFor(() => expect(mockMarkAsRead).toHaveBeenCalledTimes(2));
  });

  it('leaves a chat that only exists on this phone alone', () => {
    open({ messages: [from('them', 'm1')], conversationId: 'conv-123' });
    expect(mockMarkAsRead).not.toHaveBeenCalled();
  });
});

describe('newestFromOthers', () => {
  it('keeps the last message from someone else in each chat', () => {
    expect(
      newestFromOthers(
        [from('them', 'a1', OLD_JOB), from('them', 'a2', OLD_JOB), from('them', 'b1'), from(ME, 'b2')],
        ME,
        JOB
      )
    ).toEqual({ [OLD_JOB]: 'a2', [JOB]: 'b1' });
  });
});
