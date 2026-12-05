/**
 * ID verification must not call someone rejected who wasn't (AUTH-09).
 *
 * - identity-create-session stores requires_input before anything is
 *   submitted, and Stripe's "processing" webhook often lands after the first
 *   poll. requires_input with no rejection reason is "nothing to review yet".
 * - A sheet the user closed submitted nothing: stay on launch, no rejection.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

const mockReplace = jest.fn();
const mockInvoke = jest.fn();
const mockPresent = jest.fn();
const mockTrackEvent = jest.fn();

jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return {
    useRouter: () => ({ replace: mockReplace, push: jest.fn(), back: jest.fn() }),
    useFocusEffect: (cb: () => void | (() => void)) => {
      useEffect(() => cb(), [cb]);
    },
  };
});
jest.mock('@stripe/stripe-identity-react-native', () => ({
  presentIdentityVerificationSheet: (...a: unknown[]) => mockPresent(...a),
}));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { access_token: 'token' } }),
}));
jest.mock('../../hooks/useSafeBack', () => ({ PROFILE_FALLBACK: '/', useSafeBack: () => jest.fn() }));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...a: unknown[]) => mockTrackEvent(...a) },
}));
jest.mock('../../lib/services/sentry-service', () => ({ reportError: jest.fn() }));
jest.mock('../../lib/supabase', () => ({
  supabase: { functions: { invoke: (...a: unknown[]) => mockInvoke(...a) } },
}));
jest.mock('../../lib/themes/AppThemeContext', () => {
  const { lightTheme } = require('../../lib/themes/lightTheme');
  return { useAppThemeContext: () => ({ theme: lightTheme }) };
});
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../components/ui/branding-logo', () => ({ BrandingLogo: () => null }));
jest.mock('../../components/onboarding/OnboardingProgressDots', () => ({
  OnboardingProgressDots: () => null,
}));

import VerificationLaunchScreen from '../../app/verification/launch';
import VerificationPendingScreen from '../../app/verification/pending';

beforeEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
});

describe('pending screen', () => {
  it('keeps waiting on requires_input with no rejection reason', async () => {
    mockInvoke.mockResolvedValue({ data: { status: 'requires_input', rejectionReason: null }, error: null });

    const screen = render(<VerificationPendingScreen />);

    await waitFor(() => expect(mockInvoke).toHaveBeenCalled());
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockTrackEvent).not.toHaveBeenCalledWith(
      'identity_onboarding_outcome',
      expect.anything()
    );
    expect(screen.getByText('Reviewing your verification')).toBeTruthy();
  });

  it('says the submission has not arrived after a minute, and offers to start again', async () => {
    jest.useFakeTimers();
    mockInvoke.mockResolvedValue({ data: { status: 'requires_input', rejectionReason: null }, error: null });

    const screen = render(<VerificationPendingScreen />);
    await act(async () => {
      await Promise.resolve();
    });
    for (let i = 0; i < 16; i++) {
      await act(async () => {
        jest.advanceTimersByTime(4000);
        await Promise.resolve();
      });
    }

    expect(screen.getByText("We haven't received your submission")).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Start verification again'));
    expect(mockReplace).toHaveBeenCalledWith('/verification/launch');
    expect(mockReplace).not.toHaveBeenCalledWith('/verification/rejected');
  });

  it('shows the rejection when Stripe gave a reason', async () => {
    mockInvoke.mockResolvedValue({
      data: { status: 'requires_input', rejectionReason: 'document_expired' },
      error: null,
    });

    render(<VerificationPendingScreen />);

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/verification/rejected'));
    expect(mockTrackEvent).toHaveBeenCalledWith(
      'identity_onboarding_outcome',
      expect.objectContaining({ outcome: 'action_required' })
    );
  });
});

describe('launch screen', () => {
  beforeEach(() => {
    // jest.setup's react-native mock makes Image a string; the sheet's logo
    // needs Image.resolveAssetSource.
    require('react-native').Image = Object.assign(() => null, {
      resolveAssetSource: jest.fn(() => ({ uri: 'logo', width: 1, height: 1, scale: 1 })),
    });
    mockInvoke.mockResolvedValue({
      data: { sessionId: 'vs_1', ephemeralKeySecret: 'ek_1' },
      error: null,
    });
  });

  it('stays put, without a rejection, when the sheet is closed before finishing', async () => {
    mockPresent.mockResolvedValue({ status: 'FlowCanceled' });

    const screen = render(<VerificationLaunchScreen />);
    fireEvent.press(screen.getByLabelText('Start verification'));

    await waitFor(() => expect(screen.getByText(/nothing was submitted/)).toBeTruthy());
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockTrackEvent).toHaveBeenCalledWith(
      'identity_onboarding_outcome',
      expect.objectContaining({ outcome: 'cancelled' })
    );
    expect(mockTrackEvent).not.toHaveBeenCalledWith('identity_submitted', expect.anything());
  });

  it('goes to pending once the sheet was completed', async () => {
    mockPresent.mockResolvedValue({ status: 'FlowCompleted' });

    const screen = render(<VerificationLaunchScreen />);
    fireEvent.press(screen.getByLabelText('Start verification'));

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/verification/pending'));
    expect(mockTrackEvent).toHaveBeenCalledWith('identity_submitted', expect.anything());
  });

  it('shows an error with no raw SDK text when the sheet failed', async () => {
    mockPresent.mockResolvedValue({
      status: 'FlowFailed',
      error: { code: 'FlowFailed', message: 'com.stripe.android.identity internal exception' },
    });

    const screen = render(<VerificationLaunchScreen />);
    fireEvent.press(screen.getByLabelText('Start verification'));

    await waitFor(() => expect(screen.getByText('Try again')).toBeTruthy());
    expect(mockPresent).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/com\.stripe/)).toBeNull();
    expect(mockReplace).not.toHaveBeenCalled();
  });
});
