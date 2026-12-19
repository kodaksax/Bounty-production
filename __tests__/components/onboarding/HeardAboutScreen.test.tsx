/**
 * The onboarding "How did you hear about Bounty?" step, with the real question
 * module and hook behind it: only the network, storage and router are fakes.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

// The repo-wide mock forgets every write; these tests are about remembering.
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

const mockReplace = jest.fn();
// One object for every render, as expo-router's useRouter returns.
const mockRouter = {
  replace: (...args: unknown[]) => mockReplace(...args),
  push: jest.fn(),
  back: jest.fn(),
  canGoBack: () => true,
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

let mockIntent: 'poster' | 'hunter' | null = 'poster';
jest.mock('../../../lib/context/onboarding-context', () => ({
  useOnboarding: () => ({ data: { intent: mockIntent }, loading: false }),
}));

let mockSession: { user: { id: string } } | null = { user: { id: 'user-1' } };
jest.mock('../../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: mockSession, isLoading: false }),
}));

const mockInsert = jest.fn();
jest.mock('../../../lib/supabase', () => ({
  supabase: { from: () => ({ insert: (row: unknown) => mockInsert(row) }) },
}));

jest.mock('../../../lib/posthog', () => ({ setPersonPropertiesOnce: jest.fn() }));

const mockTrackEvent = jest.fn();
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...args: unknown[]) => mockTrackEvent(...args) },
}));

jest.mock('../../../lib/utils/error-logger', () => ({
  logger: { warning: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

jest.mock('../../../lib/haptic-feedback', () => ({ hapticFeedback: { light: jest.fn() } }));

jest.mock('../../../components/onboarding/OnboardingProgressDots', () => ({
  ONBOARDING_TOTAL_STEPS: 6,
  OnboardingProgressDots: () => null,
}));

import HeardAboutScreen from '../../../app/onboarding/heard-about';
import {
  __resetAcquisitionQuestionForTests,
  ACQUISITION_OPTIONS,
  shouldAskAcquisition,
} from '../../../lib/onboarding/acquisition-question';
import { firstStepAfterRole } from '../../../lib/onboarding/next-step-after-role';

const ROLE_STEPS = [
  ['poster', '/onboarding/poster-profile'],
  ['hunter', '/onboarding/payouts'],
] as const;

const events = () => mockTrackEvent.mock.calls;

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
  __resetAcquisitionQuestionForTests();
  mockIntent = 'poster';
  mockSession = { user: { id: 'user-1' } };
  mockInsert.mockReset().mockResolvedValue({ error: null });
});

/** Renders the step and waits until it has recorded itself as shown. */
async function renderShown() {
  const view = render(<HeardAboutScreen />);
  await waitFor(() =>
    expect(events()).toEqual([['acquisition_question_shown', { surface: 'onboarding' }]])
  );
  return view;
}

/** Lets fire-and-forget work (the save, the storage writes) finish. */
const settle = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 0))));

describe.each(ROLE_STEPS)('%s', (role, nextStep) => {
  beforeEach(() => {
    mockIntent = role;
  });

  it('saves the answer and continues in one tap', async () => {
    await renderShown();
    fireEvent.press(screen.getByLabelText('Reddit'));

    expect(mockReplace.mock.calls).toEqual([[nextStep]]);
    await settle();
    expect(mockInsert.mock.calls).toEqual([
      [{ user_id: 'user-1', source: 'reddit', surface: 'onboarding' }],
    ]);
    expect(events().slice(1)).toEqual([
      ['acquisition_question_answered', { surface: 'onboarding', source: 'reddit' }],
    ]);
  });

  it('continues without saving on Skip', async () => {
    await renderShown();
    fireEvent.press(screen.getByLabelText('Skip this question'));

    expect(mockReplace.mock.calls).toEqual([[nextStep]]);
    expect(events().slice(1)).toEqual([
      ['acquisition_question_skipped', { surface: 'onboarding' }],
    ]);
    await settle();
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('resumes past the question after the app is killed on it', async () => {
    const view = await renderShown();
    await settle();
    view.unmount();
    __resetAcquisitionQuestionForTests(); // a new process: only storage is left

    const ask = await shouldAskAcquisition('user-1', 'onboarding');
    expect(firstStepAfterRole(role, ask)).toBe(nextStep);
    expect(mockInsert).not.toHaveBeenCalled();
  });
});

describe('a save never blocks onboarding', () => {
  it.each([
    ['hangs', () => mockInsert.mockReturnValue(new Promise(() => {}))],
    ['is refused', () => mockInsert.mockResolvedValue({ error: { code: '42501' } })],
    ['rejects offline', () => mockInsert.mockRejectedValue(new Error('Network request failed'))],
    [
      'throws',
      () =>
        mockInsert.mockImplementation(() => {
          throw new Error('no client');
        }),
    ],
  ])('continues when the save %s', async (_name, arrange) => {
    arrange();
    await renderShown();
    fireEvent.press(screen.getByLabelText('Facebook'));
    expect(mockReplace.mock.calls).toEqual([['/onboarding/poster-profile']]);
    await settle();
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });

  it('continues when storage never answers', () => {
    (AsyncStorage.getItem as jest.Mock).mockReturnValueOnce(new Promise(() => {}));
    render(<HeardAboutScreen />);
    fireEvent.press(screen.getByLabelText('Skip this question'));
    expect(mockReplace.mock.calls).toEqual([['/onboarding/poster-profile']]);
  });
});

it('takes one answer however often it is tapped', async () => {
  await renderShown();
  fireEvent.press(screen.getByLabelText('TikTok'));
  fireEvent.press(screen.getByLabelText('Instagram'));
  fireEvent.press(screen.getByLabelText('Skip this question'));
  await settle();
  expect(mockInsert).toHaveBeenCalledTimes(1);
  expect(mockInsert.mock.calls[0][0].source).toBe('tiktok');
  expect(mockReplace).toHaveBeenCalledTimes(1);
  expect(events()).toHaveLength(2);
});

it('moves straight on, unasked, when this device already showed it', async () => {
  const first = await renderShown();
  await settle();
  first.unmount();
  mockTrackEvent.mockClear();

  render(<HeardAboutScreen />);
  await waitFor(() => expect(mockReplace.mock.calls).toEqual([['/onboarding/poster-profile']]));
  expect(events()).toEqual([]);
});

it('hands back to the gate when opened without a role', async () => {
  mockIntent = null;
  await renderShown();
  fireEvent.press(screen.getByLabelText('Skip this question'));
  expect(mockReplace.mock.calls).toEqual([['/onboarding']]);
});

it('offers every option as a labelled button of at least 44pt, with Other then Skip last', async () => {
  await renderShown();
  const labels = screen
    .getAllByLabelText(/.+/)
    .filter(element => element.props.accessibilityRole === 'button')
    .map(button => button.props.accessibilityLabel as string)
    .filter(label => label !== 'Go back');
  expect(labels).toHaveLength(ACQUISITION_OPTIONS.length + 1);
  expect(labels.slice(-2)).toEqual(['Other', 'Skip this question']);
  for (const label of labels) {
    const style = StyleSheet.flatten(screen.getByLabelText(label).props.style);
    expect(style.minHeight).toBeGreaterThanOrEqual(44);
    // A fixed height would clip the label at large text sizes.
    expect(style.height).toBeUndefined();
  }
});
