/**
 * Finalize and browser-launch behavior of the Stripe Connect onboarding
 * screen (app/wallet/connect/embedded-onboarding.tsx).
 */
import { act, render, waitFor } from '@testing-library/react-native';
import * as WebBrowser from 'expo-web-browser';
import ConnectOnboardingScreen from '../../app/wallet/connect/embedded-onboarding';
import { analyticsService } from '../../lib/services/analytics-service';

jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');
  return { SafeAreaView: View };
});

jest.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => ({}),
  useNavigation: () => ({ addListener: () => () => {}, isFocused: () => true }),
  useRouter: () => ({ back: jest.fn(), replace: jest.fn() }),
}));

jest.mock('expo-web-browser', () => ({ openAuthSessionAsync: jest.fn() }));

jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({
    session: { access_token: 'token', user: { id: 'user-1' } },
    profile: null,
    isLoading: false,
  }),
}));

jest.mock('../../hooks/use-payout-methods', () => ({
  usePayoutMethods: () => ({ prepareAccountReplacement: jest.fn() }),
}));

jest.mock('../../hooks/use-accessible-animation', () => ({
  useFadeAnimation: () => ({ fadeOut: jest.fn(), style: {} }),
}));

const mockRefreshFromApi = jest.fn();
jest.mock('../../lib/wallet-context', () => ({
  useWallet: () => ({ refreshFromApi: mockRefreshFromApi }),
}));

jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));

jest.mock('../../lib/services/auth-profile-service', () => ({
  authProfileService: { refreshProfile: jest.fn(() => new Promise(() => {})) },
}));

jest.mock('../../lib/moments/momentsService', () => ({
  momentsService: { enqueue: jest.fn(() => new Promise(() => {})) },
}));

jest.mock('../../lib/supabase', () => ({
  supabase: {
    from: () => ({ update: () => ({ eq: jest.fn().mockResolvedValue({ error: null }) }) }),
  },
}));

jest.mock('../../components/ui/connect-onboarding-result', () => {
  const { Text: MockText } = require('react-native');
  return {
    ConnectOnboardingResult: ({ outcome }: { outcome: string }) => (
      <MockText>{`outcome:${outcome}`}</MockText>
    ),
  };
});

// The global react-native mock in jest.setup.js has no BackHandler.
const ReactNative = require('react-native');
ReactNative.BackHandler = { addEventListener: () => ({ remove: () => {} }) };

const openAuthSessionAsync = WebBrowser.openAuthSessionAsync as jest.Mock;
const trackEvent = analyticsService.trackEvent as jest.Mock;

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

function outcomeEvents() {
  return trackEvent.mock.calls.filter(([name]) => name === 'identity_onboarding_outcome');
}

describe('ConnectOnboardingScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // The wallet refresh never settles: it must not hold "Finalizing…".
    mockRefreshFromApi.mockImplementation(() => new Promise(() => {}));
    global.fetch = jest.fn(async (url: string) =>
      String(url).endsWith('/connect/create-account-link')
        ? jsonResponse({ url: 'https://connect.stripe.com/setup/x' })
        : jsonResponse({ onboarded: false, detailsSubmitted: false, requirementsCurrentlyDue: ['external_account'] })
    ) as unknown as typeof fetch;
  });

  it('shows the outcome from verify-onboarding without waiting for the ancillary refresh', async () => {
    openAuthSessionAsync.mockResolvedValue({ type: 'cancel' });

    const { findByText } = render(<ConnectOnboardingScreen />);

    expect(await findByText('outcome:cancelled')).toBeTruthy();
    expect(mockRefreshFromApi).toHaveBeenCalledWith('token');
    const [[, props]] = outcomeEvents();
    expect(props).toMatchObject({ outcome: 'cancelled', browserResult: 'cancel' });
    expect(typeof props.finalizeMs).toBe('number');
  });

  it.each([
    [[], 'pending'],
    [['individual.verification.document'], 'action_required'],
  ])('trusts submitted details over a cancelled browser result (due: %j)', async (due, expected) => {
    openAuthSessionAsync.mockResolvedValue({ type: 'dismiss' });
    (global.fetch as jest.Mock).mockImplementation(async (url: string) =>
      String(url).endsWith('/connect/create-account-link')
        ? jsonResponse({ url: 'https://connect.stripe.com/setup/x' })
        : jsonResponse({ onboarded: false, detailsSubmitted: true, requirementsCurrentlyDue: due })
    );

    const { findByText } = render(<ConnectOnboardingScreen />);

    expect(await findByText(`outcome:${expected}`)).toBeTruthy();
  });

  it('retries the browser launch once when the auth session cannot start', async () => {
    openAuthSessionAsync
      .mockRejectedValueOnce(new Error('The authentication session could not be started.'))
      .mockResolvedValueOnce({ type: 'success' });

    const { findByText } = render(<ConnectOnboardingScreen />);

    expect(await findByText('outcome:action_required')).toBeTruthy();
    expect(openAuthSessionAsync).toHaveBeenCalledTimes(2);
  });

  it('waits for the app to become active before the retry', async () => {
    const appState = ReactNative.AppState;
    appState.currentState = 'background';
    openAuthSessionAsync
      .mockRejectedValueOnce(new Error('The authentication session could not be started.'))
      .mockResolvedValueOnce({ type: 'cancel' });

    try {
      const { findByText } = render(<ConnectOnboardingScreen />);

      await waitFor(() => expect(appState.addEventListener).toHaveBeenCalledWith('change', expect.any(Function)));
      expect(openAuthSessionAsync).toHaveBeenCalledTimes(1);

      const [, listener] = appState.addEventListener.mock.calls.at(-1);
      await act(async () => listener('active'));

      expect(await findByText('outcome:cancelled')).toBeTruthy();
      expect(openAuthSessionAsync).toHaveBeenCalledTimes(2);
    } finally {
      appState.currentState = 'active';
    }
  });

  it('shows clear copy instead of the native error when both launch attempts fail', async () => {
    openAuthSessionAsync.mockRejectedValue(new Error('The authentication session could not be started.'));

    const { findByText, queryByText } = render(<ConnectOnboardingScreen />);

    expect(await findByText('Onboarding unavailable')).toBeTruthy();
    expect(await findByText(/couldn't open Stripe's secure browser/)).toBeTruthy();
    expect(queryByText(/authentication session could not be started/)).toBeNull();
    expect(openAuthSessionAsync).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(outcomeEvents().map(([, props]) => props.reason)).toContain('open_auth_session_failed')
    );
  });
});
