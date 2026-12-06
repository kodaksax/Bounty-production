/**
 * Senior-first poster audit (2026-11-14), fix 1: a job's "Contact support"
 * pushed /tabs/need-help-screen, whose default export is the Post-a-Bounty
 * composer. It now opens /support/contact: the real ContactSupportScreen
 * form, carrying the job, and closable like any other screen.
 *
 * Since PostHog Support (2026-12-02) /support/contact opens the support chat
 * and the form is its fallback whenever the chat is unavailable. Everything
 * below the first describe runs with the chat unavailable, so it still pins
 * the form's behaviour; the last describe covers the chat taking over.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import fs from 'fs';
import path from 'path';
import React from 'react';
import { Alert } from 'react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

let mockParams: Record<string, string> = {};
let mockCanGoBack = true;
const mockBack = jest.fn();
const mockReplace = jest.fn();
const mockSubmit = jest.fn();

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({ push: jest.fn(), replace: mockReplace, back: mockBack, canGoBack: () => mockCanGoBack }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/services/feedback-service', () => ({
  SUPPORT_SUBJECT_MAX_LENGTH: 200,
  feedbackService: { submitSupportRequest: (...a: unknown[]) => mockSubmit(...a) },
}));
jest.mock('expo-image-picker', () => ({}));
jest.mock('hooks/use-auth-context', () => ({ useAuthContext: () => ({ isLoggedIn: true }) }));
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ isLoggedIn: true }) }));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('../../lib/services/stripe-internal', () => ({ invokePayments: jest.fn() }));
jest.mock('../../lib/posthog', () => ({ getAnonymousId: () => null, getSessionId: () => null }));
jest.mock('../../lib/utils/secure-storage', () => ({ getSecureItem: jest.fn(), setSecureItem: jest.fn() }));
const mockStatus = jest.fn();
jest.mock('../../lib/services/support-service', () => {
  const actual = jest.requireActual('../../lib/services/support-service');
  return { ...actual, supportService: { ...actual.supportService, status: (...a: unknown[]) => mockStatus(...a) } };
});

import ContactSupportRoute from '../../app/support/contact';

/** Renders the route and waits for the email form (the chat reports unavailable). */
async function renderForm() {
  const r = render(<ContactSupportRoute />);
  await screen.findByText('Contact Support');
  return r;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  mockParams = {};
  mockCanGoBack = true;
  mockSubmit.mockResolvedValue({ success: true });
  mockStatus.mockResolvedValue({ available: false });
});

describe('/support/contact', () => {
  it('is the support form, with the job named, not the job composer', async () => {
    mockParams = { bountyId: 'b1', bountyTitle: 'Remove old furniture from my garage' };
    await renderForm();
    expect(screen.getByText('Contact Support')).toBeTruthy();
    expect(screen.getByTestId('contact-support-job-context').props.children).toBe(
      'About your job: Remove old furniture from my garage'
    );
    expect(screen.getByLabelText('Subject').props.value).toBe('Help with "Remove old furniture from my garage"');
    expect(screen.getByText('Send Message')).toBeTruthy();
  });

  it('sends the job id along with the message', async () => {
    mockParams = { bountyId: 'b1', bountyTitle: 'Remove old furniture from my garage' };
    await renderForm();
    fireEvent.changeText(screen.getByLabelText('Details'), 'The helper never showed up.');
    fireEvent.press(screen.getByText('Send Message'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    const { subject, message } = mockSubmit.mock.calls[0][0];
    expect(subject).toBe('Help with "Remove old furniture from my garage"');
    expect(message).toContain('The helper never showed up.');
    expect(message).toContain('Job ID: b1');
    expect(message).toContain('Job: "Remove old furniture from my garage"');
  });

  it('opened without a job, it is the plain form', async () => {
    await renderForm();
    expect(screen.queryByTestId('contact-support-job-context')).toBeNull();
    expect(screen.getByLabelText('Subject').props.value).toBe('');
  });

  it('can be closed: back goes back, or home when there is nothing to go back to', async () => {
    mockParams = { bountyId: 'b1' };
    const { unmount } = await renderForm();
    fireEvent.press(screen.getByLabelText('Back'));
    expect(mockBack).toHaveBeenCalledTimes(1);
    unmount();

    mockCanGoBack = false;
    await renderForm();
    fireEvent.press(screen.getByLabelText('Back'));
    expect(mockReplace).toHaveBeenCalledWith('/tabs/bounty-app');
  });
});

describe('QA pass 2: sending, failing and retrying (2026-11-15)', () => {
  const fill = async () => {
    mockParams = { bountyId: 'b1', bountyTitle: 'Remove old furniture from my garage' };
    await renderForm();
    fireEvent.changeText(screen.getByLabelText('Details'), 'The helper never showed up.');
  };

  it('a double tap sends one message and never shows "Duplicate submission ignored"', async () => {
    let resolveSend: (v: unknown) => void = () => {};
    mockSubmit.mockReturnValue(new Promise(r => { resolveSend = r; }));
    await fill();
    // Both taps land before React re-renders the button as disabled: the
    // case `submitting` state alone can't stop.
    const send = screen.getByLabelText('Send Message');
    act(() => {
      fireEvent.press(send);
      fireEvent.press(send);
    });
    await act(async () => {
      resolveSend({ success: true });
    });
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/duplicate/i)).toBeNull();
    expect(screen.queryByTestId('feedback-form-error')).toBeNull();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Thank you!', expect.any(String), expect.any(Array)));
  });

  it('while sending, the button says so to screen readers', async () => {
    mockSubmit.mockReturnValue(new Promise(() => {}));
    await fill();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Send Message'));
    });
    const sending = screen.getByLabelText('Sending');
    expect(sending.props.accessibilityState).toEqual(expect.objectContaining({ busy: true }));
  });

  it('a failed send says so (announced), keeps what was typed, shows no "Thank you", and retries', async () => {
    mockSubmit
      .mockResolvedValueOnce({ success: false, error: 'Could not send your message. Please try again.' })
      .mockResolvedValueOnce({ success: true });
    await fill();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Send Message'));
    });
    const error = await screen.findByTestId('feedback-form-error');
    expect(error.props.accessibilityRole).toBe('alert');
    expect(error.props.accessibilityLiveRegion).toBe('polite');
    expect(screen.getByText('Could not send your message. Please try again.')).toBeTruthy();
    expect(Alert.alert).not.toHaveBeenCalledWith('Thank you!', expect.anything(), expect.anything());
    expect(screen.getByLabelText('Details').props.value).toBe('The helper never showed up.');
    expect(mockBack).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Retry submission'));
    });
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(2));
    expect(mockSubmit.mock.calls[1][0].message).toContain('Job ID: b1');
    await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Thank you!', expect.any(String), expect.any(Array)));
  });

  it('a thrown error is also a failure, not a success', async () => {
    mockSubmit.mockRejectedValueOnce(new Error('offline'));
    await fill();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Send Message'));
    });
    expect(await screen.findByText('Something went wrong. Please try again.')).toBeTruthy();
    expect(Alert.alert).not.toHaveBeenCalled();
  });
});

describe('with the support chat available', () => {
  it('opens the chat about the job instead of the form', async () => {
    mockStatus.mockResolvedValue({ available: true, mode: 'identity' });
    mockParams = { entry: 'dispute', bountyId: 'b1', bountyTitle: 'Remove old furniture from my garage' };
    render(<ContactSupportRoute />);
    // The intro sits in the list header, which the global FlatList mock does
    // not render (support-thread.test.tsx covers it); the composer is outside it.
    const input = await screen.findByTestId('support-composer-input');
    expect(input.props.placeholder).toBe('How can we help?');
    expect(screen.queryByText('Send Message')).toBeNull();
    expect(screen.queryByText('Contact Support')).toBeNull();
  });
});

describe('job screens route "Contact support" to the form', () => {
  // The lifecycle's contact_support handlers on both job screens. A source
  // check, so a future edit can't quietly point either back at the composer.
  it.each([
    'app/postings/[bountyId]/index.tsx',
    'app/in-progress/[bountyId]/hunter/index.tsx',
  ])('%s', file => {
    const src = fs.readFileSync(path.join(__dirname, '../../', file), 'utf8');
    const handler = src.slice(src.indexOf('contact_support:'), src.indexOf('contact_support:') + 300);
    expect(handler).toContain("pathname: '/support/contact'");
    expect(handler).toContain('bountyId: routeBountyId');
    expect(handler).not.toContain('need-help-screen');
  });
});
