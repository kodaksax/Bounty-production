/**
 * The "Confirm your email" code sheet: sends a code when it opens, only
 * confirms a full code, and shows plain copy when a code is refused.
 */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

const sendEmailConfirmationCode = jest.fn();
const confirmEmailWithCode = jest.fn();
jest.mock('../../lib/services/email-code-gate', () => ({
  sendEmailConfirmationCode: (...a: unknown[]) => sendEmailConfirmationCode(...a),
  confirmEmailWithCode: (...a: unknown[]) => confirmEmailWithCode(...a),
  closeEmailCodeSheet: jest.fn(),
  getEmailCodeGateState: () => ({ required: false, sheetOpen: false }),
  subscribeEmailCodeGate: () => () => undefined,
  refreshEmailCodeRequired: jest.fn(),
  resetEmailCodeGate: jest.fn(),
}));
jest.mock('../../providers/auth-provider', () => ({ useAuth: () => ({ session: null }) }));
jest.mock('../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { EmailCodeSheet, EMAIL_CODE_COPY } = require('../../components/email-code-sheet');

const EMAIL = 'new@poster.test';

describe('EmailCodeSheet', () => {
  beforeEach(() => jest.clearAllMocks());

  it('sends a code once when it opens and says where it went', async () => {
    sendEmailConfirmationCode.mockResolvedValue(undefined);
    const { findByText } = render(<EmailCodeSheet visible email={EMAIL} onClose={jest.fn()} />);
    expect(await findByText(EMAIL_CODE_COPY.sent(EMAIL))).toBeTruthy();
    expect(sendEmailConfirmationCode).toHaveBeenCalledTimes(1);
    expect(sendEmailConfirmationCode).toHaveBeenCalledWith(EMAIL, false);
  });

  it('confirms a full code', async () => {
    sendEmailConfirmationCode.mockResolvedValue(undefined);
    confirmEmailWithCode.mockResolvedValue(undefined);
    const { getByTestId } = render(<EmailCodeSheet visible email={EMAIL} onClose={jest.fn()} />);
    await waitFor(() => expect(sendEmailConfirmationCode).toHaveBeenCalled());
    fireEvent.press(getByTestId('email-code-confirm'));
    expect(confirmEmailWithCode).not.toHaveBeenCalled();
    fireEvent.changeText(getByTestId('email-code-input'), '12 34 56');
    fireEvent.press(getByTestId('email-code-confirm'));
    await waitFor(() => expect(confirmEmailWithCode).toHaveBeenCalledWith(EMAIL, '123456'));
  });

  it('says plainly when a code is refused', async () => {
    sendEmailConfirmationCode.mockResolvedValue(undefined);
    confirmEmailWithCode.mockRejectedValue({ code: 'otp_expired', message: 'Token has expired or is invalid' });
    const { getByTestId, findByText } = render(<EmailCodeSheet visible email={EMAIL} onClose={jest.fn()} />);
    await waitFor(() => expect(sendEmailConfirmationCode).toHaveBeenCalled());
    fireEvent.changeText(getByTestId('email-code-input'), '654321');
    fireEvent.press(getByTestId('email-code-confirm'));
    expect(await findByText("That code didn't work. Check it and try again, or ask for a new code.")).toBeTruthy();
  });

  it('can send a new code', async () => {
    sendEmailConfirmationCode.mockResolvedValue(undefined);
    const { getByTestId, findByText } = render(<EmailCodeSheet visible email={EMAIL} onClose={jest.fn()} />);
    await waitFor(() => expect(sendEmailConfirmationCode).toHaveBeenCalledTimes(1));
    fireEvent.press(getByTestId('email-code-resend'));
    await waitFor(() => expect(sendEmailConfirmationCode).toHaveBeenLastCalledWith(EMAIL, true));
    expect(await findByText(EMAIL_CODE_COPY.resent)).toBeTruthy();
  });
});
