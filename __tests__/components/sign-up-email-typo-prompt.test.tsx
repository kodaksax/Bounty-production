/**
 * #1272: sign-up confirms an address at once, so a mistyped one (hmail.com,
 * gmail.con on real accounts) is where receipts and payout emails go, and
 * support can't reach the person. The hint under the field was easy to miss.
 * Create Account now asks once before the account is made.
 */

import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

const trackEvent = jest.fn();
jest.mock('lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...a: unknown[]) => trackEvent(...a) },
}));

const signInWithOtp = jest.fn();
jest.mock('lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    auth: {
      signInWithPassword: jest.fn(),
      signInWithOtp: (...a: unknown[]) => signInWithOtp(...a),
    },
    from: () => ({ select: () => ({ eq: () => ({ single: jest.fn() }) }) }),
  },
}));

jest.mock('lib/config', () => ({
  config: { supabase: { anonKey: 'anon-key' } },
  supabaseKeyOnlyHeaders: jest.requireActual('lib/config').supabaseKeyOnlyHeaders,
}));
jest.mock('lib/config/api', () => ({ API_BASE_URL: 'https://api.test' }));

jest.mock('lib/storage', () => ({
  storage: { getItem: jest.fn(), setItem: jest.fn(), removeItem: jest.fn() },
}));
jest.mock('lib/storage/onboarding', () => ({
  markDeviceHasSignedIn: jest.fn(),
  hasLocalOnboardingFlag: jest.fn().mockResolvedValue(false),
}));
jest.mock('lib/services/userProfile', () => ({
  isUsernameUnique: jest.fn().mockResolvedValue(true),
  validateUsername: jest.fn(() => ({ valid: true })),
}));

const mockReplace = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ replace: mockReplace, back: jest.fn(), canGoBack: () => true }),
}));

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('components/ui/branding-logo', () => ({ BrandingLogo: () => null }));

// SignUpForm now shares its OAuth entry points with sign-in-form.tsx via
// useSocialAuth() (see WelcomeCarousel.tsx's top comment for why: role
// selection moved off the pre-auth welcome screen, so this screen picked up
// the "Continue with Apple/Google" buttons that used to live on
// onboarding/username.tsx). These mocks mirror sign-in-recovery.test.tsx's.
jest.mock('react-native-svg', () => ({
  __esModule: true,
  default: 'Svg',
  Svg: 'Svg',
  Path: 'Path',
}));
jest.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: jest.fn() }));
jest.mock('expo-apple-authentication', () => ({
  AppleAuthenticationButton: 'AppleAuthenticationButton',
  AppleAuthenticationButtonType: { SIGN_IN: 0 },
  AppleAuthenticationButtonStyle: { BLACK: 0 },
  AppleAuthenticationScope: { FULL_NAME: 0, EMAIL: 1 },
  isAvailableAsync: jest.fn().mockResolvedValue(true),
  signInAsync: jest.fn(),
}));
jest.mock('expo-auth-session', () => ({ ResponseType: { IdToken: 'id_token' } }));
jest.mock('expo-auth-session/providers/google', () => ({
  useIdTokenAuthRequest: () => [null, null, jest.fn()],
}));
jest.mock('lib/posthog', () => ({
  capture: jest.fn(),
  identify: jest.fn(),
}));
jest.mock('lib/utils/auth-diagnostics', () => ({
  emitAuthLoginSuccess: jest.fn().mockResolvedValue(undefined),
  runAuthStageWithTimeout: ({ run }: { run: (s: AbortSignal) => PromiseLike<unknown> }) =>
    Promise.resolve(run(new AbortController().signal)),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { SignUpForm } = require('../../app/auth/sign-up-form');

function fillForm(utils: ReturnType<typeof render>, email: string) {
  fireEvent.changeText(utils.getByPlaceholderText('username'), 'tester');
  fireEvent.changeText(utils.getByPlaceholderText('you@example.com'), email);
  fireEvent.changeText(utils.getByPlaceholderText('Create a password'), 'CorrectHorse1!');
}

function registeredEmails(): string[] {
  return ((global as any).fetch as jest.Mock).mock.calls
    .filter(([url]) => String(url).endsWith('/auth/register'))
    .map(([, init]) => JSON.parse(init.body).email);
}

describe('sign-up asks about a likely email typo once (#1272)', () => {
  beforeEach(() => {
    trackEvent.mockClear();
    (global as any).fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      text: async () => JSON.stringify({ error: 'Email already registered' }),
    });
  });

  it('asks before creating an account for a typo domain', async () => {
    const utils = render(<SignUpForm />);
    fillForm(utils, 'helper@hmail.com');
    fireEvent.press(utils.getByLabelText('Create account'));

    await waitFor(() => expect(utils.getByTestId('email-typo-prompt')).toBeTruthy());
    expect(utils.getByText(/receipts and payout emails/)).toBeTruthy();
    expect(utils.getByText('helper@gmail.com')).toBeTruthy();
    expect(registeredEmails()).toEqual([]);
  });

  it('"Use" fixes the field, and the next Create Account sends the corrected address', async () => {
    const utils = render(<SignUpForm />);
    fillForm(utils, 'helper@hmail.com');
    fireEvent.press(utils.getByLabelText('Create account'));
    await waitFor(() => expect(utils.getByLabelText('Use helper@gmail.com')).toBeTruthy());

    fireEvent.press(utils.getByLabelText('Use helper@gmail.com'));
    expect(utils.getByPlaceholderText('you@example.com').props.value).toBe('helper@gmail.com');
    expect(utils.queryByTestId('email-typo-prompt')).toBeNull();

    fireEvent.press(utils.getByLabelText('Create account'));
    await waitFor(() => expect(registeredEmails()).toEqual(['helper@gmail.com']));
  });

  it('"Keep" creates the account with the address as typed, without asking again', async () => {
    const utils = render(<SignUpForm />);
    fillForm(utils, 'helper@hmail.com');
    fireEvent.press(utils.getByLabelText('Create account'));
    await waitFor(() => expect(utils.getByLabelText(/^Keep helper@hmail.com/)).toBeTruthy());

    fireEvent.press(utils.getByLabelText(/^Keep helper@hmail.com/));
    await waitFor(() => expect(registeredEmails()).toEqual(['helper@hmail.com']));
    expect(utils.queryByTestId('email-typo-prompt')).toBeNull();
  });

  it('does not ask about an address with no likely typo', async () => {
    const utils = render(<SignUpForm />);
    fillForm(utils, 'helper@msn.com');
    fireEvent.press(utils.getByLabelText('Create account'));

    await waitFor(() => expect(registeredEmails()).toEqual(['helper@msn.com']));
    expect(utils.queryByTestId('email-typo-prompt')).toBeNull();
  });
});
