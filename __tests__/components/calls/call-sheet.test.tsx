/**
 * The call sheet (components/calls/call-sheet.tsx), with the server mocked.
 *
 * What this pins down: the dialer only opens on a number the server handed
 * over; a refusal shows its one helpful action; the sheet never claims to
 * know how a call went, because Bounty can't see it.
 */
import * as React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { lightTheme } from '../../../lib/themes/lightTheme';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));

const mockCapture = jest.fn();
jest.mock('lib/posthog', () => ({ capture: (...a: unknown[]) => mockCapture(...a) }));
const mockReveal = jest.fn();
const mockDial = jest.fn();
const mockSetEnabled = jest.fn();
jest.mock('../../../lib/services/call-service', () => ({
  callService: {
    revealNumber: (...a: unknown[]) => mockReveal(...a),
    dial: (...a: unknown[]) => mockDial(...a),
    setCallsEnabled: (...a: unknown[]) => mockSetEnabled(...a),
  },
}));
const mockSendOtp = jest.fn();
const mockVerifyOtp = jest.fn();
jest.mock('../../../lib/services/phone-verification-service', () => ({
  sendPhoneOTP: (...a: unknown[]) => mockSendOtp(...a),
  verifyPhoneOTP: (...a: unknown[]) => mockVerifyOtp(...a),
}));

import { CallSheet } from '../../../components/calls/call-sheet';

function renderSheet(props: Partial<React.ComponentProps<typeof CallSheet>> = {}) {
  const onMessage = jest.fn();
  const onClose = jest.fn();
  const onSettled = jest.fn();
  const utils = render(
    <CallSheet
      visible
      onClose={onClose}
      bountyId="b1"
      otherUserId="u2"
      otherName="Maria"
      entryPoint="thread_header"
      onMessage={onMessage}
      onSettled={onSettled}
      {...props}
    />
  );
  return { ...utils, onMessage, onClose, onSettled };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDial.mockResolvedValue(true);
});

it('asks the server for the number and opens the dialer on it', async () => {
  mockReveal.mockResolvedValue({ ok: true, phone: '+12025550102' });
  const { findByText, getByTestId } = renderSheet();
  await findByText('Calling Maria');
  expect(mockReveal).toHaveBeenCalledWith({ bountyId: 'b1', otherUserId: 'u2', entryPoint: 'thread_header' });
  expect(mockDial).toHaveBeenCalledWith('+12025550102');
  expect(getByTestId('call-dialed-text').props.children).toContain('Maria will see your number');
});

it('never opens the dialer when the server refuses', async () => {
  mockReveal.mockResolvedValue({ ok: false, reason: 'not_funded' });
  const { findByTestId } = renderSheet();
  await findByTestId('call-refused');
  expect(mockDial).not.toHaveBeenCalled();
});

it('asks the caller to verify their phone, saying both numbers are shared', async () => {
  mockReveal.mockResolvedValue({ ok: false, reason: 'caller_no_phone' });
  const { findByTestId, getByTestId, getByText } = renderSheet();
  await findByTestId('call-add-phone');
  expect(getByText(/Maria will see your number, and you'll see theirs/)).toBeTruthy();
  fireEvent.press(getByTestId('call-add-phone'));
  expect(getByTestId('add-phone-form')).toBeTruthy();
});

it('verifies the phone through the app\'s phone verification, then tries again', async () => {
  mockReveal.mockResolvedValueOnce({ ok: false, reason: 'caller_no_phone' }).mockResolvedValueOnce({ ok: true, phone: '+12025550102' });
  mockSendOtp.mockResolvedValue({ success: true, message: 'sent' });
  mockVerifyOtp.mockResolvedValue({ success: true, message: 'ok' });
  const { findByTestId, getByTestId, onSettled } = renderSheet();
  fireEvent.press(await findByTestId('call-add-phone'));
  fireEvent.changeText(getByTestId('add-phone-number'), '(202) 555-0101');
  fireEvent.press(getByTestId('add-phone-send'));
  await waitFor(() => expect(mockSendOtp).toHaveBeenCalledWith('(202) 555-0101'));
  fireEvent.changeText(await findByTestId('add-phone-code'), '123456');
  fireEvent.press(getByTestId('add-phone-confirm'));
  await waitFor(() => expect(mockVerifyOtp).toHaveBeenCalledWith('(202) 555-0101', '123456'));
  await waitFor(() => expect(mockDial).toHaveBeenCalledWith('+12025550102'));
  expect(onSettled).toHaveBeenCalled();
  expect(mockReveal).toHaveBeenLastCalledWith({ bountyId: 'b1', otherUserId: 'u2', entryPoint: 'call_sheet' });
});

it('shows the verification error text', async () => {
  mockReveal.mockResolvedValue({ ok: false, reason: 'caller_no_phone' });
  mockSendOtp.mockResolvedValue({ success: false, message: 'Too many attempts. Please wait 1 minute before trying again.' });
  const { findByTestId, getByTestId } = renderSheet();
  fireEvent.press(await findByTestId('call-add-phone'));
  fireEvent.changeText(getByTestId('add-phone-number'), '2025550101');
  fireEvent.press(getByTestId('add-phone-send'));
  expect((await findByTestId('add-phone-error')).props.children).toContain('Too many attempts');
});

it('offers a message, not a call, when the other person can\'t take calls', async () => {
  mockReveal.mockResolvedValue({ ok: false, reason: 'recipient_no_phone' });
  const { findByTestId, onMessage } = renderSheet();
  fireEvent.press(await findByTestId('call-message'));
  expect(onMessage).toHaveBeenCalled();
});

it('tells a device without a phone app which number to call', async () => {
  mockReveal.mockResolvedValue({ ok: true, phone: '+12025550199' });
  mockDial.mockResolvedValue(false);
  const { findByTestId, queryByTestId } = renderSheet();
  const text = await findByTestId('call-dialed-text');
  expect(text.props.children).toContain('(202) 555-0199');
  expect(queryByTestId('call-redial')).toBeNull();
});

it('can open the dialer again', async () => {
  mockReveal.mockResolvedValue({ ok: true, phone: '+12025550102' });
  const { findByTestId } = renderSheet();
  fireEvent.press(await findByTestId('call-redial'));
  expect(mockDial).toHaveBeenCalledTimes(2);
  expect(mockReveal).toHaveBeenCalledTimes(1);
});

it('turns calls back on, then tries again', async () => {
  mockReveal.mockResolvedValueOnce({ ok: false, reason: 'caller_calls_off' }).mockResolvedValueOnce({ ok: true, phone: '+12025550102' });
  mockSetEnabled.mockResolvedValue({ hasPhone: true, last4: '0101', callsEnabled: true });
  const { findByTestId } = renderSheet();
  fireEvent.press(await findByTestId('call-turn-on'));
  await waitFor(() => expect(mockSetEnabled).toHaveBeenCalledWith(true));
  await waitFor(() => expect(mockReveal).toHaveBeenCalledTimes(2));
});

it('a failure offers Try again', async () => {
  mockReveal.mockResolvedValueOnce({ ok: false, reason: 'network' }).mockResolvedValueOnce({ ok: true, phone: '+12025550102' });
  const { findByTestId } = renderSheet();
  fireEvent.press(await findByTestId('call-retry'));
  await waitFor(() => expect(mockDial).toHaveBeenCalled());
});

describe('usage analytics', () => {
  const job = { bountyId: 'b1', callerRole: 'poster' as const, jobStatus: 'in_progress', hiredAt: new Date(Date.now() - 5.5 * 3_600_000).toISOString() };
  const sent = (event: string) => mockCapture.mock.calls.filter(([e]) => e === event).map(([, p]) => p);

  it('records the dialer opening, with where the job was', async () => {
    mockReveal.mockResolvedValue({ ok: true, phone: '+12025550102' });
    const { findByTestId } = renderSheet({ job });
    fireEvent.press(await findByTestId('call-redial'));
    expect(sent('call_dialer_opened')).toEqual([
      expect.objectContaining({ bounty_id: 'b1', caller_role: 'poster', job_status: 'in_progress', hours_since_hire: 5, call_entry_point: 'thread_header' }),
    ]);
    // Dialing again is a redial, not a second call.
    expect(sent('call_sheet_action')).toEqual([expect.objectContaining({ call_action: 'redial', call_refused_reason: null })]);
    expect(JSON.stringify(mockCapture.mock.calls)).not.toMatch(/2025550102/);
  });

  it('records what someone did about a refusal', async () => {
    mockReveal.mockResolvedValue({ ok: false, reason: 'recipient_no_phone' });
    const { findByTestId, onMessage } = renderSheet({ job });
    fireEvent.press(await findByTestId('call-message'));
    expect(onMessage).toHaveBeenCalled();
    expect(sent('call_sheet_action')).toEqual([expect.objectContaining({ call_action: 'message', call_refused_reason: 'recipient_no_phone' })]);
    expect(sent('call_dialer_opened')).toEqual([]);
  });

  it('a job update while the sheet is open does not place another call', async () => {
    mockReveal.mockResolvedValue({ ok: true, phone: '+12025550102' });
    const { findByTestId, rerender } = renderSheet({ job });
    await findByTestId('call-redial');
    rerender(<CallSheet visible onClose={jest.fn()} bountyId="b1" otherUserId="u2" otherName="Maria" entryPoint="thread_header" job={{ ...job, jobStatus: 'cancellation_requested' }} />);
    expect(mockReveal).toHaveBeenCalledTimes(1);
    expect(mockDial).toHaveBeenCalledTimes(1);
  });
});

describe('which job the call is about (#1078)', () => {
  it('names the job under the title, so both people know what the call is for', async () => {
    mockReveal.mockResolvedValue({ ok: true, phone: '+12025550102' });
    const { getByTestId } = renderSheet({ jobTitle: 'Move a couch upstairs' });
    expect(getByTestId('call-job')).toBeTruthy();
    await waitFor(() => expect(mockReveal).toHaveBeenCalled());
    const textOf = (n: any): string =>
      typeof n === 'string' ? n : Array.isArray(n) ? n.map(textOf).join(' ') : n && n.children ? textOf(n.children) : '';
    expect(textOf(getByTestId('call-job'))).toContain('About the job: Move a couch upstairs');
  });

  it('leaves the line out when the title is not known', () => {
    mockReveal.mockReturnValue(new Promise(() => {}));
    const { queryByTestId } = renderSheet();
    expect(queryByTestId('call-job')).toBeNull();
  });
});
