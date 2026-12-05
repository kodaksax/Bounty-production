/**
 * The call sheet (components/calls/call-sheet.tsx), with the server mocked.
 *
 * What this pins down: the sheet only ever shows what the server says.
 * "On the phone" appears only for a session the server marked connected;
 * a refusal shows its one helpful action; a live call survives Hide.
 */
import * as React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { lightTheme } from '../../../lib/themes/lightTheme';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));

const mockStart = jest.fn();
const mockDial = jest.fn();
const mockCancel = jest.fn();
const mockSetEnabled = jest.fn();
const mockSendCode = jest.fn();
jest.mock('../../../lib/services/call-service', () => ({
  callService: {
    startCall: (...a: unknown[]) => mockStart(...a),
    dial: (...a: unknown[]) => mockDial(...a),
    cancelCall: (...a: unknown[]) => mockCancel(...a),
    setCallsEnabled: (...a: unknown[]) => mockSetEnabled(...a),
    sendPhoneCode: (...a: unknown[]) => mockSendCode(...a),
    confirmPhoneCode: jest.fn(),
  },
}));

let mockSession: any = null;
jest.mock('../../../hooks/useCallSession', () => ({
  useCallSession: (id: string | null) => ({ session: id ? mockSession : null, reload: jest.fn() }),
}));

import { CallSheet } from '../../../components/calls/call-sheet';

function renderSheet(props: Partial<React.ComponentProps<typeof CallSheet>> = {}) {
  const onMessage = jest.fn();
  const onClose = jest.fn();
  const utils = render(
    <CallSheet
      visible
      onClose={onClose}
      bountyId="b1"
      otherUserId="u2"
      otherName="Maria"
      entryPoint="thread_header"
      onMessage={onMessage}
      {...props}
    />
  );
  return { ...utils, onMessage, onClose };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSession = null;
  mockDial.mockResolvedValue(true);
});

it('starts the call through the server and opens the dialer on the Bounty number', async () => {
  mockStart.mockResolvedValue({ ok: true, sessionId: 's1', dialNumber: '+12025550199' });
  const { findByText } = renderSheet();
  await findByText('Your phone is calling Bounty');
  expect(mockStart).toHaveBeenCalledWith({ bountyId: 'b1', recipientId: 'u2', entryPoint: 'thread_header' });
  expect(mockDial).toHaveBeenCalledWith('+12025550199');
});

it('shows "Add my phone number" when the caller has none, then the number form', async () => {
  mockStart.mockResolvedValue({ ok: false, reason: 'caller_no_phone' });
  const { findByTestId, getByTestId, getByText } = renderSheet();
  await findByTestId('call-add-phone');
  expect(getByText(/Maria won't see your number/)).toBeTruthy();
  fireEvent.press(getByTestId('call-add-phone'));
  expect(getByTestId('add-phone-form')).toBeTruthy();
  expect(mockDial).not.toHaveBeenCalled();
});

it('offers a message, not a call, when the other person can\'t take calls', async () => {
  mockStart.mockResolvedValue({ ok: false, reason: 'recipient_no_phone' });
  const { findByTestId, onMessage } = renderSheet();
  fireEvent.press(await findByTestId('call-message'));
  expect(onMessage).toHaveBeenCalled();
});

it('never says "On the phone" until the server says connected', async () => {
  mockStart.mockResolvedValue({ ok: true, sessionId: 's1', dialNumber: '+12025550199' });
  mockSession = { id: 's1', status: 'ringing', answered_at: null };
  const view = renderSheet();
  await view.findByText('Ringing Maria');
  expect(view.queryByText(/On the phone/)).toBeNull();
  expect(view.getByTestId('call-cancel')).toBeTruthy();
  expect(view.queryByTestId('call-clock')).toBeNull();

  mockSession = { id: 's1', status: 'connected', answered_at: new Date(Date.now() - 65_000).toISOString() };
  view.rerender(
    <CallSheet visible onClose={jest.fn()} bountyId="b1" otherUserId="u2" otherName="Maria" entryPoint="thread_header" />
  );
  await view.findByText('On the phone with Maria');
  expect(view.getByTestId('call-clock')).toBeTruthy();
  expect(view.queryByTestId('call-cancel')).toBeNull();
});

it('after a missed call, offers to call again or send a message', async () => {
  mockStart.mockResolvedValue({ ok: true, sessionId: 's1', dialNumber: '+12025550199' });
  mockSession = { id: 's1', status: 'missed', answered_at: null };
  const { findByText, getByTestId, onMessage } = renderSheet();
  await findByText("Maria didn't answer");
  fireEvent.press(getByTestId('call-message'));
  expect(onMessage).toHaveBeenCalled();
  mockStart.mockClear();
  fireEvent.press(getByTestId('call-again'));
  await waitFor(() => expect(mockStart).toHaveBeenCalledTimes(1));
});

it('cancels a ringing call through the server', async () => {
  mockStart.mockResolvedValue({ ok: true, sessionId: 's1', dialNumber: '+12025550199' });
  mockSession = { id: 's1', status: 'ringing', answered_at: null };
  mockCancel.mockResolvedValue({ ok: true });
  const { findByTestId } = renderSheet();
  fireEvent.press(await findByTestId('call-cancel'));
  await waitFor(() => expect(mockCancel).toHaveBeenCalledWith('s1'));
});

it('tells a device without a phone app which number to call', async () => {
  mockStart.mockResolvedValue({ ok: true, sessionId: 's1', dialNumber: '+12025550199' });
  mockDial.mockResolvedValue(false);
  const { findByTestId } = renderSheet();
  const fallback = await findByTestId('call-dial-fallback');
  expect(fallback.props.children).toContain('(202) 555-0199');
});

it('reopening during a live call shows that call instead of starting another', async () => {
  mockStart.mockResolvedValue({ ok: true, sessionId: 's1', dialNumber: '+12025550199' });
  mockSession = { id: 's1', status: 'ringing', answered_at: null };
  const props = { onClose: jest.fn(), bountyId: 'b1', otherUserId: 'u2', otherName: 'Maria', entryPoint: 'thread_header' as const };
  const view = render(<CallSheet visible {...props} />);
  await view.findByText('Ringing Maria');
  view.rerender(<CallSheet visible={false} {...props} />);
  view.rerender(<CallSheet visible {...props} />);
  await act(async () => {});
  expect(mockStart).toHaveBeenCalledTimes(1);
  expect(view.getByText('Ringing Maria')).toBeTruthy();
});

it('turns calls back on, then tries again', async () => {
  mockStart.mockResolvedValueOnce({ ok: false, reason: 'caller_calls_off' }).mockResolvedValueOnce({ ok: true, sessionId: 's2', dialNumber: '+12025550199' });
  mockSetEnabled.mockResolvedValue({ hasPhone: true, last4: '0101', callsEnabled: true });
  const { findByTestId } = renderSheet();
  fireEvent.press(await findByTestId('call-turn-on'));
  await waitFor(() => expect(mockSetEnabled).toHaveBeenCalledWith(true));
  await waitFor(() => expect(mockStart).toHaveBeenCalledTimes(2));
});
