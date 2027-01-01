/**
 * The email code before a new email account's first post or offer
 * (lib/services/email-code-gate.ts, migration 20261231220000). Covers reading
 * the server's answer, spotting the server's refusal, and that a confirmed
 * code carries on with the post that was waiting.
 */

const signInWithOtp = jest.fn();
const verifyOtp = jest.fn();
const rpc = jest.fn();
jest.mock('lib/supabase', () => ({
  supabase: {
    auth: {
      signInWithOtp: (...a: unknown[]) => signInWithOtp(...a),
      verifyOtp: (...a: unknown[]) => verifyOtp(...a),
    },
    rpc: (...a: unknown[]) => rpc(...a),
  },
}));

const trackEvent = jest.fn();
jest.mock('lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...a: unknown[]) => trackEvent(...a) },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const gate = require('../../../lib/services/email-code-gate');

const EMAIL = 'new@poster.test';

describe('email code gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    gate.resetEmailCodeGate();
  });

  it('reads "required" from the server', async () => {
    rpc.mockResolvedValueOnce({ data: { required: true }, error: null });
    await expect(gate.refreshEmailCodeRequired()).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledWith('email_code_status');
    expect(gate.getEmailCodeGateState().required).toBe(true);
  });

  it('reads a failed check as not required (the server still refuses)', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    await expect(gate.refreshEmailCodeRequired()).resolves.toBe(false);
    expect(gate.getEmailCodeGateState().required).toBe(false);
  });

  it('spots the server refusal in every shape the services pass on', () => {
    expect(gate.isEmailCodeRequiredError('email_code_required: Confirm your email to continue.')).toBe(true);
    expect(gate.isEmailCodeRequiredError({ message: 'email_code_required: Confirm your email to continue.' })).toBe(true);
    expect(gate.isEmailCodeRequiredError({ message: 'x', hint: 'email_code_required' })).toBe(true);
    expect(gate.isEmailCodeRequiredError(new Error('This bounty is no longer accepting applications.'))).toBe(false);
    expect(gate.isEmailCodeRequiredError(null)).toBe(false);
  });

  it('sends the code without creating an account, tagged confirm_email', async () => {
    signInWithOtp.mockResolvedValueOnce({ error: null });
    await gate.sendEmailConfirmationCode(EMAIL);
    expect(signInWithOtp).toHaveBeenCalledWith({ email: EMAIL, options: { shouldCreateUser: false } });
    expect(trackEvent).toHaveBeenCalledWith('auth_otp_sent', expect.objectContaining({ source: 'confirm_email' }));
    expect(JSON.stringify(trackEvent.mock.calls)).not.toContain(EMAIL);
  });

  it('confirms, closes the sheet and carries on with what was waiting', async () => {
    const waiting = jest.fn();
    gate.openEmailCodeSheet(waiting);
    expect(gate.getEmailCodeGateState()).toEqual({ required: true, sheetOpen: true });
    verifyOtp.mockResolvedValueOnce({ data: { session: { user: { user_metadata: {} } } }, error: null });
    rpc.mockResolvedValueOnce({ data: { confirmed: true }, error: null });
    await gate.confirmEmailWithCode(EMAIL, '123456');
    expect(verifyOtp).toHaveBeenCalledWith({ email: EMAIL, token: '123456', type: 'email' });
    expect(rpc).toHaveBeenCalledWith('confirm_email_code');
    expect(gate.getEmailCodeGateState()).toEqual({ required: false, sheetOpen: false });
    expect(waiting).toHaveBeenCalledTimes(1);
  });

  it('a wrong code leaves the sheet open and runs nothing', async () => {
    const waiting = jest.fn();
    gate.openEmailCodeSheet(waiting);
    verifyOtp.mockResolvedValueOnce({ data: null, error: { code: 'otp_expired', message: 'Token has expired or is invalid' } });
    await expect(gate.confirmEmailWithCode(EMAIL, '000000')).rejects.toBeTruthy();
    expect(rpc).not.toHaveBeenCalledWith('confirm_email_code');
    expect(gate.getEmailCodeGateState().sheetOpen).toBe(true);
    expect(waiting).not.toHaveBeenCalled();
  });

  it('"Not now" drops what was waiting', async () => {
    const waiting = jest.fn();
    gate.openEmailCodeSheet(waiting);
    gate.closeEmailCodeSheet();
    verifyOtp.mockResolvedValueOnce({ data: { session: { user: {} } }, error: null });
    rpc.mockResolvedValueOnce({ data: { confirmed: true }, error: null });
    await gate.confirmEmailWithCode(EMAIL, '123456');
    expect(waiting).not.toHaveBeenCalled();
  });

  it('notifies subscribers', () => {
    const listener = jest.fn();
    const stop = gate.subscribeEmailCodeGate(listener);
    gate.openEmailCodeSheet();
    expect(listener).toHaveBeenCalled();
    stop();
  });
});
