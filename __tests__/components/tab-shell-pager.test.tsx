/**
 * The tab shell's pager commits a tab only when a finger moved it. On iOS,
 * focusing a field in the composer can scroll the pager too, which used to
 * throw people off the Post tab onto Home (PR #1321).
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

const mockParams: { tab?: string } = {};
jest.mock('expo-router', () => ({
  Redirect: () => null,
  useFocusEffect: (cb: () => void) => require('react').useEffect(cb, [cb]),
  useLocalSearchParams: () => mockParams,
  useRouter: () => mockRouter,
}));
const mockRouter = { push: jest.fn(), replace: jest.fn() };

const mockStub = (name: string) => () => {
  const { Text } = require('react-native');
  return <Text>{name}</Text>;
};
jest.mock('../../app/tabs/my-jobs-screen', () => ({ MyJobsScreen: mockStub('my-jobs') }));
jest.mock('../../app/tabs/need-help-screen', () => ({ NeedHelpScreen: mockStub('post') }));
jest.mock('app/tabs/profile-screen', () => ({ ProfileScreen: mockStub('profile') }));
jest.mock('app/tabs/wallet-screen', () => ({ WalletScreen: mockStub('wallet') }));
jest.mock('components/bounty-feed', () => ({
  BountyFeed: require('react').forwardRef(function Feed() {
    return null;
  }),
}));
jest.mock('components/connection-status', () => ({ ConnectionStatus: () => null }));
jest.mock('../../components/moments/MomentSheet', () => ({ MomentSheet: () => null }));
jest.mock('../../components/pending-job-link-opener', () => ({ PendingJobLinkOpener: () => null }));
jest.mock('../../components/resume-composer-sheet', () => ({ ResumeComposerSheet: () => null }));
jest.mock('../../app/hooks/useResumeComposerPrompt', () => ({
  useResumeComposerPrompt: () => ({ draftTitle: null, onContinue: jest.fn(), onDismiss: jest.fn() }),
}));
jest.mock('../../providers/moments-provider', () => ({
  MomentsProvider: ({ children }: { children: React.ReactNode }) => children,
}));
// The tab bar reports the highlighted tab and lets a test tap one.
jest.mock('components/ui/floating-tab-bar', () => ({
  FloatingTabBar: ({ activeScreen, onNavigate }: { activeScreen: string; onNavigate: (k: string) => void }) => {
    const { Text } = require('react-native');
    return (
      <>
        <Text testID="bar">{activeScreen}</Text>
        <Text testID="tap-wallet" onPress={() => onNavigate('wallet')}>
          w
        </Text>
      </>
    );
  },
}));
jest.mock('components/ui/bottom-nav', () => ({ BottomNav: () => null }));
jest.mock('react-native-gesture-handler', () => ({
  Gesture: { Native: () => ({}) },
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
}));
const mockAuth = {
  session: { user: { id: 'u1' } },
  isLoading: false,
  profile: { id: 'u1', onboarding_completed: true },
};
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => mockAuth }));
jest.mock('../../hooks/useTabBackToFeed', () => ({ useTabBackToFeed: jest.fn() }));
jest.mock('../../hooks/useConversations', () => ({ useConversations: () => ({ totalUnreadCount: 0 }) }));
jest.mock('../../hooks/useJobsWaitingCount', () => ({ useJobsWaitingCount: () => 0 }));
jest.mock('../../lib/applications/application-alerts-context', () => ({
  useApplicationAlerts: () => ({ newCount: 0 }),
}));
jest.mock('../../lib/context/notification-context', () => ({ useNotifications: () => ({ unreadCount: 0 }) }));
jest.mock('../../app/hooks/useBountyDraft', () => ({ useBountyDraftInProgress: () => false }));
jest.mock('../../lib/admin-context', () => ({
  useAdmin: () => ({ isAdmin: false, isAdminTabEnabled: false }),
}));
const mockTrackTab = jest.fn();
jest.mock('../../lib/analytics/screen-tracking', () => ({
  clearShellTab: jest.fn(),
  trackShellTabView: (...args: unknown[]) => mockTrackTab(...args),
}));
jest.mock('../../components/replay-mask', () => ({
  ReplayMask: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../lib/services/auth-profile-service', () => ({
  authProfileService: { profileRowStatus: jest.fn(), updateProfile: jest.fn() },
}));
jest.mock('../../lib/services/navigation-intent', () => ({
  navigationIntent: { getAndClearPendingNavigation: async () => null },
}));
jest.mock('../../lib/storage/onboarding', () => ({
  clearPendingOnboardingProfile: jest.fn(),
  getOnboardingCompleteKey: () => 'k',
  readPendingOnboardingProfile: async () => null,
}));
jest.mock('../../lib/storage/last-screen', () => ({ saveLastScreen: jest.fn(async () => undefined) }));

import { BountyApp } from '../../app/tabs/bounty-app';

const WIDTH = 400;
// Left to right: messages, wallet, bounty (Home), postings (Post), profile.
const at = (page: number) => ({
  nativeEvent: { contentOffset: { x: page * WIDTH, y: 0 }, contentSize: {}, layoutMeasurement: {} },
});
const pager = () => screen.UNSAFE_getAllByProps({ pagingEnabled: true })[0];
const bar = () => screen.getByTestId('bar').props.children;
const reportedSources = () => mockTrackTab.mock.calls.map(c => c[1].source);

async function openOn(tab: string) {
  mockParams.tab = tab;
  render(<BountyApp />);
  await act(async () => {});
  fireEvent(pager(), 'layout', { nativeEvent: { layout: { width: WIDTH, height: 800, x: 0, y: 0 } } });
  mockTrackTab.mockClear();
}

describe('tab shell pager', () => {
  it('stays on Post when the pager moves without a drag', async () => {
    await openOn('postings');
    fireEvent(pager(), 'momentumScrollEnd', at(2));
    expect(bar()).toBe('postings');
    expect(mockTrackTab).not.toHaveBeenCalled();
  });

  it('commits the tab a swipe lands on', async () => {
    await openOn('postings');
    fireEvent(pager(), 'scrollBeginDrag', at(3));
    fireEvent(pager(), 'scrollEndDrag', at(2.6));
    fireEvent(pager(), 'momentumScrollEnd', at(2));
    expect(bar()).toBe('bounty');
    expect(reportedSources()).toEqual(['swipe']);
  });

  it('commits both tabs when a second swipe starts before the first settles', async () => {
    await openOn('postings');
    fireEvent(pager(), 'scrollBeginDrag', at(3));
    fireEvent(pager(), 'scrollEndDrag', at(2.6));
    fireEvent(pager(), 'scrollBeginDrag', at(2.1));
    fireEvent(pager(), 'momentumScrollEnd', at(2.1));
    fireEvent(pager(), 'scrollEndDrag', at(1.6));
    fireEvent(pager(), 'momentumScrollEnd', at(1));
    expect(bar()).toBe('wallet');
    expect(reportedSources()).toEqual(['swipe', 'swipe']);
  });

  it('still switches on a tab bar tap', async () => {
    await openOn('bounty');
    fireEvent.press(screen.getByTestId('tap-wallet'));
    expect(bar()).toBe('wallet');
    expect(reportedSources()).toEqual(['tab']);
  });
});
