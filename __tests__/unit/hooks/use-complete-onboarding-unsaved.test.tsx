/**
 * Finishing onboarding when the profile write can't be confirmed (AUTH-08).
 * The user still gets into the app (the local flag and the repair in
 * app/tabs/bounty-app.tsx exist for that), but their answers are kept for the
 * repair instead of being wiped with the draft, the failure is recorded, and
 * the completion event says the profile wasn't saved.
 */
import { act, renderHook } from '@testing-library/react-native';

const mockReplace = jest.fn();
const mockUpdateProfile = jest.fn();
const mockRefreshProfile = jest.fn();
const mockTakeLastUpdateError = jest.fn();
const mockClearData = jest.fn();
const mockTrackEvent = jest.fn();
const mockReportError = jest.fn();
const mockShowToast = jest.fn();

jest.mock('expo-router', () => ({ useRouter: () => ({ replace: mockReplace }) }));
jest.mock('../../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { access_token: 't', user: { id: 'user-1' } } }),
}));
jest.mock('../../../hooks/useAuthProfile', () => ({ useAuthProfile: () => ({ userId: 'user-1' }) }));
jest.mock('../../../lib/bounty-format-context', () => ({ useBountyFormat: () => ({ bountyFormat: 'cards' }) }));
jest.mock('../../../lib/context/onboarding-context', () => ({
  CURRENT_ONBOARDING_VERSION: 3,
  useOnboarding: () => ({
    data: { intent: 'poster', displayName: 'Maya', bio: 'I fix bikes', skills: ['bikes'] },
    clearData: mockClearData,
  }),
}));
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: {
    trackEvent: (...a: unknown[]) => mockTrackEvent(...a),
    updateUserProperties: jest.fn(),
  },
}));
jest.mock('../../../lib/services/auth-profile-service', () => ({
  authProfileService: {
    updateProfile: (...a: unknown[]) => mockUpdateProfile(...a),
    refreshProfile: (...a: unknown[]) => mockRefreshProfile(...a),
    takeLastUpdateError: () => mockTakeLastUpdateError(),
  },
}));
jest.mock('../../../lib/services/notification-service', () => ({
  notificationService: { requestPermissionsAndRegisterToken: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../../lib/services/cached-data-service', () => ({
  cachedDataService: { setCache: jest.fn() },
  CACHE_KEYS: { USER_PROFILE: (id: string) => `p:${id}` },
}));
jest.mock('../../../lib/services/userProfile', () => ({
  userProfileService: { getProfile: jest.fn(), checkCompleteness: jest.fn() },
}));
jest.mock('../../../lib/services/monitoring', () => ({
  reportError: (...a: unknown[]) => mockReportError(...a),
}));
jest.mock('../../../lib/toast', () => ({ showToast: (...a: unknown[]) => mockShowToast(...a) }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCompleteOnboarding } from '../../../hooks/useCompleteOnboarding';

const PENDING_KEY = '@bounty_onboarding_pending_profile:user-1';

beforeEach(() => {
  jest.clearAllMocks();
  mockClearData.mockResolvedValue(undefined);
  mockRefreshProfile.mockResolvedValue(null);
  mockTakeLastUpdateError.mockReturnValue(null);
});

function setItemCalls(key: string) {
  return (AsyncStorage.setItem as jest.Mock).mock.calls.filter((c) => c[0] === key);
}

it('keeps the answers and records the failure when the profile write fails', async () => {
  mockUpdateProfile.mockResolvedValue(null);
  mockRefreshProfile.mockResolvedValue({ id: 'user-1', onboarding_completed: false });

  const { result } = renderHook(() => useCompleteOnboarding('/tabs/bounty-app'));
  await act(async () => {
    await result.current.complete();
  });

  const kept = setItemCalls(PENDING_KEY);
  expect(kept).toHaveLength(1);
  expect(JSON.parse(kept[0][1])).toMatchObject({
    onboarding_completed: true,
    display_name: 'Maya',
    about: 'I fix bikes',
    skills: ['bikes'],
    primary_role: 'poster',
  });

  expect(mockReportError).toHaveBeenCalledTimes(1);
  expect(mockReportError.mock.calls[0][0].operation).toBe('onboarding.complete');
  expect(mockShowToast).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining('Your answers are kept') })
  );
  expect(mockTrackEvent).toHaveBeenCalledWith(
    'onboarding_completed',
    expect.objectContaining({ profile_saved: false })
  );
  // Never stranded on the last screen.
  expect(mockReplace).toHaveBeenCalledWith('/tabs/bounty-app');
});

it('drops any kept copy and says nothing when the write is confirmed', async () => {
  mockUpdateProfile.mockResolvedValue({ id: 'user-1', onboarding_completed: true });

  const { result } = renderHook(() => useCompleteOnboarding('/tabs/bounty-app'));
  await act(async () => {
    await result.current.complete();
  });

  expect(setItemCalls(PENDING_KEY)).toHaveLength(0);
  expect(AsyncStorage.removeItem).toHaveBeenCalledWith(PENDING_KEY);
  expect(mockReportError).not.toHaveBeenCalled();
  expect(mockShowToast).not.toHaveBeenCalled();
  expect(mockTrackEvent).toHaveBeenCalledWith(
    'onboarding_completed',
    expect.objectContaining({ profile_saved: true })
  );
});

it('counts a write that landed but timed out as saved once a re-read shows it', async () => {
  mockUpdateProfile.mockResolvedValue(null);
  mockRefreshProfile.mockResolvedValue({ id: 'user-1', onboarding_completed: true });

  const { result } = renderHook(() => useCompleteOnboarding('/tabs/bounty-app'));
  await act(async () => {
    await result.current.complete();
  });

  expect(setItemCalls(PENDING_KEY)).toHaveLength(0);
  expect(mockReportError).not.toHaveBeenCalled();
  // The cached copy predates the write, so it can't answer this (#1365).
  expect(mockRefreshProfile.mock.calls[0][0]).toEqual({ skipCache: true });
});

it('reports the real reason the write failed, not unknown_error (#1365)', async () => {
  mockUpdateProfile.mockResolvedValue(null);
  mockTakeLastUpdateError.mockReturnValue({ code: '42501', message: 'permission denied' });

  const { result } = renderHook(() => useCompleteOnboarding('/tabs/bounty-app'));
  await act(async () => {
    await result.current.complete();
  });

  expect(mockReportError.mock.calls[0][0].code).toBe('42501');
});
