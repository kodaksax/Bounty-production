/**
 * #1154: Profile › Bounties Posted loaded once, so a post, edit or completion
 * made on another device showed only after leaving and reopening the profile.
 * It now watches the person's bounties and re-reads quietly: no skeleton, and a
 * failed re-read keeps the list on screen.
 */
import { act, render, screen } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockGetByUserId = jest.fn();
let mockLive: { topic: string; watch: { table: string; filter: string }[]; onChange: () => void; enabled?: boolean };

jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { user: { id: 'viewer-1' } } }),
}));
jest.mock('../../hooks/useRealtimeRefresh', () => ({
  useRealtimeRefresh: (args: any) => {
    mockLive = args;
  },
}));
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('lib/services/bounty-service', () => ({
  bountyService: { getByUserId: (...a: unknown[]) => mockGetByUserId(...a) },
}));
jest.mock('../../lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('../../hooks/useNormalizedProfile', () => ({ useNormalizedProfile: () => ({ profile: null, loading: false }) }));
jest.mock('../../components/ui/avatar', () => ({ Avatar: () => null, AvatarFallback: () => null, AvatarImage: () => null }));
jest.mock('../../components/bountydetailmodal', () => ({ BountyDetailModal: () => null }));
jest.mock('../../components/ui/skeleton-loaders', () => {
  const { Text } = require('react-native');
  return { BountyRowsSkeleton: () => <Text>loading-skeleton</Text> };
});

import { ProfileBountyHistorySection } from '../../components/profile-bounty-history-section';

const job = (id: string, title: string, status = 'open') => ({
  id,
  title,
  username: 'poster',
  amount: 60,
  is_for_honor: false,
  status,
  poster_id: 'poster-1',
  poster_avatar: null,
  work_type: 'in_person',
});

const flush = () => act(async () => {});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('Profile › Bounties Posted stays live (#1154)', () => {
  it("watches this person's bounties", async () => {
    mockGetByUserId.mockResolvedValue([job('b1', 'Mow the front lawn')]);
    render(<ProfileBountyHistorySection userId="poster-1" />);
    await screen.findByLabelText(/Mow the front lawn/);
    expect(mockLive.enabled).toBe(true);
    expect(mockLive.watch).toEqual([{ table: 'bounties', filter: 'poster_id=eq.poster-1' }]);
  });

  it('shows a change from another device without a skeleton', async () => {
    mockGetByUserId.mockResolvedValue([job('b1', 'Mow the front lawn')]);
    render(<ProfileBountyHistorySection userId="poster-1" />);
    await screen.findByLabelText(/Mow the front lawn/);

    let finish!: (rows: unknown[]) => void;
    mockGetByUserId.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    act(() => mockLive.onChange());
    // While the re-read is in flight the list stays as it was.
    expect(screen.queryByText('loading-skeleton')).toBeNull();
    expect(screen.getByLabelText(/Mow the front lawn/)).toBeTruthy();

    await act(async () => finish([job('b2', 'Paint the fence'), job('b1', 'Mow the front lawn')]));
    expect(screen.getByLabelText(/Paint the fence/)).toBeTruthy();
    expect(mockGetByUserId).toHaveBeenCalledTimes(2);
  });

  it('keeps the list when a quiet re-read fails', async () => {
    mockGetByUserId.mockResolvedValue([job('b1', 'Mow the front lawn')]);
    render(<ProfileBountyHistorySection userId="poster-1" />);
    await screen.findByLabelText(/Mow the front lawn/);

    mockGetByUserId.mockRejectedValueOnce(new Error('offline'));
    act(() => mockLive.onChange());
    await flush();
    expect(screen.getByLabelText(/Mow the front lawn/)).toBeTruthy();
    expect(screen.queryByText(/Failed to load|couldn.t load/i)).toBeNull();
  });

  it('an older read finishing late does not replace a newer one', async () => {
    mockGetByUserId.mockResolvedValue([job('b1', 'Mow the front lawn')]);
    render(<ProfileBountyHistorySection userId="poster-1" />);
    await screen.findByLabelText(/Mow the front lawn/);

    let finishSlow!: (rows: unknown[]) => void;
    mockGetByUserId.mockImplementationOnce(() => new Promise((r) => (finishSlow = r)));
    act(() => mockLive.onChange());
    mockGetByUserId.mockResolvedValueOnce([job('b1', 'Mow the front lawn', 'completed')]);
    act(() => mockLive.onChange());
    await flush();
    await act(async () => finishSlow([job('b9', 'Stale row')]));
    expect(screen.queryByLabelText(/Stale row/)).toBeNull();
  });
});
