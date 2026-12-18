/**
 * Coverage for the onboarding role step (app/onboarding/role-select.tsx).
 *
 * The step is one tap: picking a card records the role and advances. The
 * invariants are that a tap routes to the right next step, that a double tap
 * can't push that step twice, and that nothing is pre-selected on the
 * user's behalf (the answer feeds declared intent).
 */
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';

const mockPush = jest.fn();
let mockFocusEffect: (() => void) | null = null;
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn(), canGoBack: () => false }),
  useFocusEffect: (cb: () => void) => {
    mockFocusEffect = cb;
  },
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

let mockSession: { user: { id: string } } | null = null;
jest.mock('../../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: mockSession, isLoading: false }),
}));

const mockShouldAsk = jest.fn();
jest.mock('../../../lib/onboarding/acquisition-question', () => ({
  shouldAskAcquisition: (...args: unknown[]) => mockShouldAsk(...args),
}));

const mockUpdateData = jest.fn();
let mockIntent: 'poster' | 'hunter' | null = null;
jest.mock('../../../lib/context/onboarding-context', () => ({
  useOnboarding: () => ({ data: { intent: mockIntent }, updateData: mockUpdateData }),
}));

const mockTrackEvent = jest.fn();
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...args: unknown[]) => mockTrackEvent(...args) },
}));

const mockUpdateProfile = jest.fn();
jest.mock('../../../lib/services/auth-profile-service', () => ({
  authProfileService: { updateProfile: (...args: unknown[]) => mockUpdateProfile(...args) },
}));

jest.mock('../../../lib/haptic-feedback', () => ({
  hapticFeedback: { light: jest.fn(), success: jest.fn(), error: jest.fn(), medium: jest.fn() },
}));

jest.mock('../../../components/onboarding/OnboardingProgressDots', () => ({
  ONBOARDING_TOTAL_STEPS: 6,
  OnboardingProgressDots: () => null,
}));

import RoleSelectScreen from '../../../app/onboarding/role-select';

const POSTER = /^Get something done/;
const HUNTER = /^Earn money/;

beforeEach(() => {
  jest.clearAllMocks();
  mockUpdateProfile.mockResolvedValue({ id: 'user-1' });
  mockIntent = null;
  mockFocusEffect = null;
  mockSession = { user: { id: 'user-1' } };
  mockShouldAsk.mockResolvedValue(false);
});

/** Renders the screen as focused, with the "already asked?" lookup done. */
async function renderFocused() {
  const view = render(<RoleSelectScreen />);
  await act(async () => {
    mockFocusEffect?.();
  });
  return view;
}

describe('onboarding role step', () => {
  it('records the poster role and advances in a single tap', async () => {
    const { getByLabelText } = await renderFocused();
    fireEvent.press(getByLabelText(POSTER));

    expect(mockUpdateData).toHaveBeenCalledWith({ intent: 'poster' });
    expect(mockTrackEvent).toHaveBeenCalledWith('role_selected', {
      role: 'poster',
      surface: 'onboarding',
    });
    expect(mockPush).toHaveBeenCalledWith('/onboarding/poster-profile');
  });

  it('routes hunters to payout setup', async () => {
    const { getByLabelText } = await renderFocused();
    fireEvent.press(getByLabelText(HUNTER));

    expect(mockUpdateData).toHaveBeenCalledWith({ intent: 'hunter' });
    expect(mockPush).toHaveBeenCalledWith('/onboarding/payouts');
  });

  it.each([
    ['poster', POSTER],
    ['hunter', HUNTER],
  ])('asks a new %s how they heard about Bounty before their own step', async (_role, card) => {
    mockShouldAsk.mockResolvedValue(true);
    const { getByLabelText } = await renderFocused();
    fireEvent.press(getByLabelText(card));
    expect(mockShouldAsk).toHaveBeenCalledWith('user-1', 'onboarding');
    expect(mockPush).toHaveBeenCalledWith('/onboarding/heard-about');
  });

  it('does not make the tap wait for the lookup', async () => {
    mockShouldAsk.mockReturnValue(new Promise(() => {}));
    const { getByLabelText } = await renderFocused();
    fireEvent.press(getByLabelText(POSTER));
    expect(mockPush).toHaveBeenCalledWith('/onboarding/heard-about');
  });

  it('skips the question when nobody is signed in to answer it', async () => {
    mockSession = null;
    const { getByLabelText } = await renderFocused();
    fireEvent.press(getByLabelText(POSTER));
    expect(mockShouldAsk).not.toHaveBeenCalled();
    expect(mockPush).toHaveBeenCalledWith('/onboarding/poster-profile');
  });

  it('ignores a second tap until the screen regains focus', async () => {
    const { getByLabelText } = await renderFocused();
    fireEvent.press(getByLabelText(POSTER));
    fireEvent.press(getByLabelText(HUNTER));
    expect(mockPush).toHaveBeenCalledTimes(1);

    // Back to this screen to change the answer.
    mockFocusEffect?.();
    fireEvent.press(getByLabelText(HUNTER));
    expect(mockPush).toHaveBeenCalledTimes(2);
    expect(mockPush).toHaveBeenLastCalledWith('/onboarding/payouts');
  });

  it('pre-selects nothing and has no Continue gate', async () => {
    const { getByLabelText, queryByLabelText } = await renderFocused();
    expect(getByLabelText(POSTER).props.accessibilityState).toEqual({ selected: false });
    expect(getByLabelText(HUNTER).props.accessibilityState).toEqual({ selected: false });
    expect(queryByLabelText('Continue')).toBeNull();
    expect(mockUpdateData).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockUpdateProfile).not.toHaveBeenCalled();
  });

  // SBA-13: primary_role used to be written only at onboarding completion,
  // so anyone who stopped after this step stayed NULL.
  it('saves primary_role as soon as the role is chosen', async () => {
    const { getByLabelText } = await renderFocused();
    fireEvent.press(getByLabelText(HUNTER));
    expect(mockUpdateProfile).toHaveBeenCalledWith(
      { primary_role: 'hunter' },
      { roleChangeSource: 'onboarding' }
    );
  });

  it('saves the changed answer when the user comes back and switches', async () => {
    const { getByLabelText } = await renderFocused();
    fireEvent.press(getByLabelText(POSTER));
    mockFocusEffect?.();
    fireEvent.press(getByLabelText(HUNTER));
    expect(mockUpdateProfile.mock.calls).toEqual([
      [{ primary_role: 'poster' }, { roleChangeSource: 'onboarding' }],
      [{ primary_role: 'hunter' }, { roleChangeSource: 'onboarding' }],
    ]);
  });

  it('still advances when the profile write fails', async () => {
    mockUpdateProfile.mockRejectedValueOnce(new Error('offline'));
    const { getByLabelText } = await renderFocused();
    fireEvent.press(getByLabelText(POSTER));
    expect(mockPush).toHaveBeenCalledWith('/onboarding/poster-profile');
    // Let the rejection settle: it must be handled, not thrown.
    await Promise.resolve();
  });
});
