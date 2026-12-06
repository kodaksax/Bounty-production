const alert = jest.fn();
let platformOS = 'ios';
jest.mock('react-native', () => ({
  Alert: { alert: (...args: unknown[]) => alert(...args) },
  Platform: {
    get OS() {
      return platformOS;
    },
  },
}));

const showToast = jest.fn();
jest.mock('../../../lib/toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));

const reportError = jest.fn();
jest.mock('../../../lib/services/monitoring', () => ({ reportError: (...args: unknown[]) => reportError(...args) }));

// eslint-disable-next-line import/first
import { normalizeError } from '../../../lib/utils/app-error';
// eslint-disable-next-line import/first
import { handleError, presentError } from '../../../lib/utils/present-error';

describe('presentError', () => {
  beforeEach(() => {
    alert.mockClear();
    showToast.mockClear();
    reportError.mockClear();
    platformOS = 'ios';
  });

  it('shows nothing and reports nothing for a cancellation', () => {
    presentError(normalizeError({ code: 'Canceled' }));
    expect(alert).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  it('uses a toast with "Try again" for a retryable failure', () => {
    const onRetry = jest.fn();
    presentError(normalizeError(new Error('Network request failed')), { onRetry, screen: 'feed' });
    expect(alert).not.toHaveBeenCalled();
    const toast = showToast.mock.calls[0][0];
    expect(toast.tone).toBe('error');
    expect(toast.action.label).toBe('Try again');
    toast.action.onPress();
    expect(onRetry).toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith(expect.anything(), { screen: 'feed', recovery: 'retry_offered' });
  });

  it('asks before anything else when a payment outcome is unknown', () => {
    const onCheckStatus = jest.fn();
    const onRetry = jest.fn();
    presentError(normalizeError({ type: 'network_error', code: 'TIMEOUT' }, { kind: 'payment' }), {
      onCheckStatus,
      onRetry,
    });
    expect(showToast).not.toHaveBeenCalled();
    const [, , buttons] = alert.mock.calls[0];
    expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Check status', 'OK']);
    // No "Try again": an unknown payment must be checked, not resent.
    expect(JSON.stringify(buttons)).not.toMatch(/Try again/);
    buttons[0].onPress();
    expect(onCheckStatus).toHaveBeenCalled();
  });

  it('falls back to a toast on web, where Alert.alert does nothing', () => {
    platformOS = 'web';
    presentError(normalizeError({ type: 'network_error', code: 'TIMEOUT' }, { kind: 'payment' }), {
      onCheckStatus: jest.fn(),
    });
    expect(alert).not.toHaveBeenCalled();
    expect(showToast.mock.calls[0][0].action.label).toBe('Check status');
  });

  it('routes an expired session to sign in', () => {
    const onSignIn = jest.fn();
    presentError(normalizeError({ status: 401, message: 'Unauthorized' }), { onSignIn });
    const [, , buttons] = alert.mock.calls[0];
    buttons[0].onPress();
    expect(onSignIn).toHaveBeenCalled();
  });

  it('offers no retry for a non-retryable error', () => {
    presentError(normalizeError({ status: 403, message: 'Forbidden' }), { onRetry: jest.fn() });
    expect(showToast.mock.calls[0][0].action).toBeUndefined();
  });

  it('handleError normalizes, reports and returns the AppError', () => {
    const err = handleError(new Error('boom'), { operation: 'x.y', workflow: 'bounty' });
    expect(err.operation).toBe('x.y');
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledTimes(1);
  });
});
