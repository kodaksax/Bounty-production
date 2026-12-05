/**
 * components/support/support-thread: the support chat with the Bounty team.
 *
 * Covers the states a real person meets: starting a conversation (with the
 * job attached), a send that fails offline and is retried without retyping,
 * the chat being unavailable (the email form takes over), opening a
 * conversation with an unread reply (marked read), a guest without an email,
 * and a conversation that will not load.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockTrack = jest.fn();
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('components/ui/settings-screen-header', () => ({ SettingsScreenHeader: () => null }));
jest.mock('../../components/ui/keyboard-avoiding', () => {
  const { View } = require('react-native');
  return { KeyboardAvoidingScreen: ({ children }: any) => <View>{children}</View> };
});
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: (...a: unknown[]) => mockTrack(...a) } }));
jest.mock('../../lib/services/stripe-internal', () => ({ invokePayments: jest.fn() }));
jest.mock('../../lib/posthog', () => ({ getAnonymousId: () => null, getSessionId: () => null }));
jest.mock('../../lib/utils/secure-storage', () => ({ getSecureItem: jest.fn(), setSecureItem: jest.fn() }));

// The global react-native mock (jest.setup.js) renders FlatList as an empty
// host element; this one renders header, rows and footer like the real one.
const RN = require('react-native');
RN.FlatList = React.forwardRef((props: any, ref: any) => {
  React.useImperativeHandle(ref, () => ({ scrollToEnd: () => {} }));
  const { data = [], renderItem, keyExtractor, ListHeaderComponent, ListFooterComponent } = props;
  return React.createElement(
    'FlatList',
    {},
    ListHeaderComponent ?? null,
    data.map((item: any, index: number) => React.createElement(React.Fragment, { key: keyExtractor(item, index) }, renderItem({ item, index }))),
    ListFooterComponent ?? null
  );
});

import { SupportThread, splitContext } from '../../components/support/support-thread';
import type { SupportService } from '../../lib/services/support-service';

const TICKET = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

function makeService(overrides: Partial<SupportService> = {}): jest.Mocked<SupportService> {
  return {
    status: jest.fn().mockResolvedValue({ available: true, mode: 'identity', unread_count: 0 }),
    tickets: jest.fn().mockResolvedValue([]),
    messages: jest.fn().mockResolvedValue({ status: 'new', messages: [], unreadCount: 0 }),
    send: jest.fn().mockResolvedValue({ ticket_id: TICKET, message_id: 'm1', status: 'new', created_at: '2026-12-02T10:00:00Z', new_ticket: true }),
    markRead: jest.fn().mockResolvedValue(0),
    ...overrides,
  } as unknown as jest.Mocked<SupportService>;
}

beforeEach(() => mockTrack.mockClear());

test('splitContext separates the server-added job line from the message', () => {
  expect(splitContext('Help\n\n---\nJob: "TV" · open')).toEqual({ body: 'Help', context: 'Job: "TV" · open' });
  expect(splitContext('Just text')).toEqual({ body: 'Just text', context: null });
});

test('starts a conversation about a job and confirms it was sent', async () => {
  const service = makeService({
    messages: jest.fn().mockResolvedValue({
      status: 'new',
      messages: [{ id: 'm1', content: 'My payout is stuck\n\n---\nJob: "Mount a TV" · completed', author_type: 'customer', author_name: null, created_at: '2026-12-02T10:00:00Z' }],
      unreadCount: 0,
    }),
  });
  const screen = render(
    <SupportThread ticketId={null} entryPoint="hunter_payout" bountyId="b-1" bountyTitle="Mount a TV" onBack={jest.fn()} service={service} pollMs={0} />
  );
  await screen.findByTestId('support-thread-intro');
  expect(screen.getByText('About your job: Mount a TV')).toBeTruthy();

  fireEvent.changeText(screen.getByTestId('support-composer-input'), 'My payout is stuck');
  await act(async () => {
    fireEvent.press(screen.getByTestId('support-composer-send'));
  });

  expect(service.send).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'My payout is stuck', ticketId: null, entryPoint: 'hunter_payout', bountyId: 'b-1' })
  );
  await screen.findByTestId('support-thread-sent-note');
  expect(screen.getByText('My payout is stuck')).toBeTruthy();
  expect(screen.getByText('Job: "Mount a TV" · completed')).toBeTruthy();
  expect(mockTrack).toHaveBeenCalledWith('support_ticket_created', expect.objectContaining({ ticket_id: TICKET, entry_point: 'hunter_payout', bounty_id: 'b-1' }));
  expect(mockTrack).not.toHaveBeenCalledWith('support_ticket_viewed', expect.anything());
});

test('a send that fails offline keeps the text and can be retried', async () => {
  const send = jest
    .fn()
    .mockRejectedValueOnce({ type: 'network_error', code: 'NETWORK_ERROR' })
    .mockResolvedValueOnce({ ticket_id: TICKET, message_id: 'm1', status: 'new', created_at: 'x', new_ticket: true });
  const service = makeService({ send });
  const screen = render(<SupportThread ticketId={null} entryPoint="help_center" onBack={jest.fn()} service={service} pollMs={0} />);
  await screen.findByTestId('support-thread-intro');

  fireEvent.changeText(screen.getByTestId('support-composer-input'), 'Card was charged twice');
  await act(async () => {
    fireEvent.press(screen.getByTestId('support-composer-send'));
  });
  const failed = await screen.findByTestId('support-message-failed');
  expect(screen.getByText('Card was charged twice')).toBeTruthy();
  expect(mockTrack).toHaveBeenCalledWith('support_error', expect.objectContaining({ action: 'create_ticket', code: 'network' }));

  await act(async () => {
    fireEvent.press(failed);
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toMatchObject({ message: 'Card was charged twice', ticketId: null });
  await waitFor(() => expect(screen.queryByTestId('support-message-failed')).toBeNull());
});

test('when the chat is unavailable, the fallback (email form) is shown', async () => {
  const service = makeService({ status: jest.fn().mockResolvedValue({ available: false }) });
  const screen = render(
    <SupportThread ticketId={null} entryPoint="dispute" onBack={jest.fn()} service={service} pollMs={0} fallback={<Text>EMAIL FORM</Text>} />
  );
  await screen.findByText('EMAIL FORM');
  expect(mockTrack).toHaveBeenCalledWith('support_opened', expect.objectContaining({ entry_point: 'dispute', available: false }));
});

test('opening a conversation with an unread reply shows it and marks it read', async () => {
  const service = makeService({
    messages: jest.fn().mockResolvedValue({
      status: 'open',
      messages: [
        { id: 'm1', content: 'Help please', author_type: 'customer', author_name: null, created_at: '2026-12-02T10:00:00Z' },
        { id: 'm2', content: 'We refunded you.', author_type: 'support', author_name: 'Sam', created_at: '2026-12-02T11:00:00Z' },
      ],
      unreadCount: 1,
    }),
  });
  const screen = render(<SupportThread ticketId={TICKET} entryPoint="notification" onBack={jest.fn()} service={service} pollMs={0} />);
  await screen.findByText('We refunded you.');
  expect(screen.getByText('Sam')).toBeTruthy();
  await waitFor(() => expect(service.markRead).toHaveBeenCalledWith(TICKET));
  expect(mockTrack).toHaveBeenCalledWith('support_ticket_viewed', expect.objectContaining({ ticket_id: TICKET, unread_count: 1 }));
  await waitFor(() => expect(mockTrack).toHaveBeenCalledWith('support_ticket_marked_read', expect.objectContaining({ ticket_id: TICKET })));
});

test('a guest must give an email before a new conversation is sent', async () => {
  const service = makeService({ status: jest.fn().mockResolvedValue({ available: true, mode: 'guest' }) });
  const screen = render(<SupportThread ticketId={null} entryPoint="sign_in" onBack={jest.fn()} service={service} pollMs={0} />);
  await screen.findByTestId('support-guest-email');

  fireEvent.changeText(screen.getByTestId('support-composer-input'), 'I cannot sign in');
  await act(async () => {
    fireEvent.press(screen.getByTestId('support-composer-send'));
  });
  expect(service.send).not.toHaveBeenCalled();
  expect(screen.getByText('Please add your email so we can reply.')).toBeTruthy();

  fireEvent.changeText(screen.getByTestId('support-guest-email'), 'pat@example.com');
  await act(async () => {
    fireEvent.press(screen.getByTestId('support-composer-send'));
  });
  expect(service.send).toHaveBeenCalledWith(expect.objectContaining({ guestEmail: 'pat@example.com', entryPoint: 'sign_in' }));
});

test('a conversation that will not load says so and offers a retry', async () => {
  const messages = jest
    .fn()
    .mockRejectedValueOnce({ type: 'api_error', code: 'support_unavailable', status: 503, message: 'Request failed (503): Support chat is unavailable right now.' })
    .mockResolvedValueOnce({ status: 'open', messages: [{ id: 'm1', content: 'Hello', author_type: 'customer', author_name: null, created_at: 'x' }], unreadCount: 0 });
  const service = makeService({ messages });
  const screen = render(<SupportThread ticketId={TICKET} entryPoint="help_center" onBack={jest.fn()} service={service} pollMs={0} />);
  await screen.findByTestId('support-thread-error');
  expect(screen.getByText('Support chat is unavailable right now.')).toBeTruthy();
  await act(async () => {
    fireEvent.press(screen.getByText('Try again'));
  });
  await screen.findByText('Hello');
});
