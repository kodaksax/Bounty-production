/**
 * The post-publish second chance: hooks/useAcquisitionQuestion.ts on the
 * 'first_post' surface, as app/screens/CreateBounty/index.tsx uses it.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, renderHook, waitFor } from '@testing-library/react-native';

// The repo-wide mock forgets every write; these tests are about remembering.
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

const mockInsert = jest.fn();
const mockMaybeSingle = jest.fn();
jest.mock('../../lib/supabase', () => ({
  supabase: {
    from: () => ({
      insert: (row: unknown) => mockInsert(row),
      select: () => ({ eq: () => ({ maybeSingle: mockMaybeSingle }) }),
    }),
  },
}));
jest.mock('../../lib/posthog', () => ({ setPersonPropertiesOnce: jest.fn() }));
jest.mock('../../lib/utils/error-logger', () => ({
  logger: { warning: jest.fn(), error: jest.fn(), info: jest.fn() },
}));
const mockTrackEvent = jest.fn();
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...args: unknown[]) => mockTrackEvent(...args) },
}));

import { useAcquisitionQuestion } from '../../hooks/useAcquisitionQuestion';
import {
  __resetAcquisitionQuestionForTests,
  recordAcquisitionSurface,
} from '../../lib/onboarding/acquisition-question';

const mount = (enabled = true) =>
  renderHook(
    (props: { enabled: boolean }) =>
      useAcquisitionQuestion({ surface: 'first_post', userId: 'user-1', ...props }),
    { initialProps: { enabled } }
  );

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
  __resetAcquisitionQuestionForTests();
  mockInsert.mockReset().mockResolvedValue({ error: null });
  mockMaybeSingle.mockReset().mockResolvedValue({ data: null, error: null });
  await recordAcquisitionSurface('user-1', 'onboarding', 'skipped');
});

it('asks nothing, and reads nothing, until the confirmation is in front of the poster', async () => {
  const { result, rerender } = mount(false);
  await act(async () => {});
  expect(result.current.status).toBe('checking');
  expect(mockMaybeSingle).not.toHaveBeenCalled();

  rerender({ enabled: true });
  await waitFor(() => expect(result.current.status).toBe('ask'));
  expect(mockTrackEvent.mock.calls).toEqual([
    ['acquisition_question_shown', { surface: 'first_post' }],
  ]);
});

it('stays up when the surface is hidden and comes back', async () => {
  const { result, rerender } = mount();
  await waitFor(() => expect(result.current.status).toBe('ask'));
  rerender({ enabled: false });
  rerender({ enabled: true });
  await act(async () => {});
  expect(result.current.status).toBe('ask');
  expect(mockTrackEvent).toHaveBeenCalledTimes(1);
});

it('saves a late answer under first_post', async () => {
  const { result } = mount();
  await waitFor(() => expect(result.current.status).toBe('ask'));
  act(() => result.current.answer('friend'));
  expect(result.current.status).toBe('answered');
  await waitFor(() =>
    expect(mockInsert.mock.calls).toEqual([
      [{ user_id: 'user-1', source: 'friend', surface: 'first_post' }],
    ])
  );
});

it('never asks again after a second skip', async () => {
  const first = mount();
  await waitFor(() => expect(first.result.current.status).toBe('ask'));
  act(() => first.result.current.skip());
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 0))));
  first.unmount();
  __resetAcquisitionQuestionForTests();

  const second = mount();
  await waitFor(() => expect(second.result.current.status).toBe('not_needed'));
  expect(mockInsert).not.toHaveBeenCalled();
});
