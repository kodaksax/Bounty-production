/**
 * The compact feed starts its list below the floating "your bounty" card, so
 * the card doesn't hide the first job's title (#1209).
 */
import { act, cleanup, render, waitFor } from '@testing-library/react-native';
import React from 'react';

jest.mock('react-native', () => {
  const ReactMock = require('react');
  const passthrough =
    (name: string) =>
    ({ children, ...props }: any) =>
      ReactMock.createElement(name, props, children);

  // Keeps contentContainerStyle, which is what these tests read.
  const FlatList = ReactMock.forwardRef((props: any, _ref: any) =>
    ReactMock.createElement('FlatList', {
      contentContainerStyle: props.contentContainerStyle,
    })
  );

  const immediate = () => ({ start: (cb?: () => void) => cb?.() });
  const Animated = {
    Value: jest.fn().mockImplementation(() => ({ setValue: jest.fn(), interpolate: jest.fn() })),
    event: jest.fn().mockReturnValue(jest.fn()),
    createAnimatedComponent: (c: any) => c,
    timing: jest.fn(immediate),
    parallel: jest.fn(immediate),
    sequence: jest.fn(immediate),
    stagger: jest.fn(immediate),
    loop: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })),
    View: passthrough('Animated.View'),
    FlatList,
  };

  return {
    Platform: { OS: 'ios', select: (obj: any) => obj.ios ?? obj.default },
    StyleSheet: { create: (s: any) => s, flatten: (s: any) => s, hairlineWidth: 1 },
    Dimensions: { get: () => ({ width: 375, height: 812 }) },
    useWindowDimensions: () => ({ width: 375, height: 812, scale: 2, fontScale: 1 }),
    Keyboard: { addListener: () => ({ remove: () => {} }), dismiss: () => {} },
    Animated,
    FlatList,
    Modal: passthrough('Modal'),
    Pressable: passthrough('Pressable'),
    RefreshControl: passthrough('RefreshControl'),
    View: passthrough('View'),
    Text: passthrough('Text'),
    TouchableOpacity: passthrough('TouchableOpacity'),
    ScrollView: passthrough('ScrollView'),
    Alert: { alert: jest.fn() },
    Easing: {
      in: (fn: any) => fn,
      out: (fn: any) => fn,
      inOut: (fn: any) => fn,
      cubic: (t: number) => t,
      ease: (t: number) => t,
    },
    AccessibilityInfo: {
      isReduceMotionEnabled: jest.fn().mockResolvedValue(false),
      addEventListener: jest.fn().mockReturnValue({ remove: jest.fn() }),
    },
  };
});

let mockFormat = 'compact';
jest.mock('../../lib/bounty-format-context', () => ({
  useBountyFormat: () => ({ bountyFormat: mockFormat, setBountyFormat: jest.fn() }),
}));
// Stands in for the cards: the test says how far down they reach.
jest.mock('../../components/my-bounty-progress-banner', () => ({
  ...jest.requireActual('../../components/my-bounty-progress-banner'),
  MyBountyProgressCarousel: ({ onCoverChange }: any) =>
    require('react').createElement('View', { testID: 'progress-carousel', onCoverChange }),
}));

jest.mock('expo-linear-gradient', () => ({ LinearGradient: () => null }));
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useIsFocused: () => true,
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('../../components/notifications/notification-bell', () => ({
  NotificationBell: () => null,
}));
jest.mock('../../components/bounty-compact-item', () => ({ BountyCompactItem: () => null }));
jest.mock('../../components/bounty-grid-feed', () => ({ BountyGridFeed: () => null }));
jest.mock('../../components/bounty-list-item', () => ({ BountyListItem: () => null }));
jest.mock('../../components/bounty-feed-skeleton', () => ({ BountyFeedSkeleton: () => null }));
jest.mock('../../components/ui/empty-state', () => ({ EmptyState: () => null }));
jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'user-123' }));
jest.mock('../../hooks/useForegroundRefresh', () => ({ useForegroundRefresh: () => {} }));
jest.mock(
  'app/hooks/useLocation',
  () => ({ useLocation: () => ({ location: null, permission: { granted: true } }) }),
  { virtual: true }
);
jest.mock('../../lib/services/location-service', () => ({
  locationService: { calculateDistance: jest.fn().mockReturnValue(1) },
}));
jest.mock('../../lib/storage', () => ({
  storage: {
    getItem: jest.fn().mockResolvedValue(null),
    setItem: jest.fn().mockResolvedValue(undefined),
  },
}));
// The viewer has one open bounty of their own, so the cards are mounted.
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: {
    getAll: jest.fn(async (opts: any) =>
      opts?.statuses ? [{ id: 'mine', title: 'Mine', status: 'open', poster_id: 'user-123' }] : []
    ),
    getOpenCount: jest.fn().mockResolvedValue(0),
  },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../lib/services/completion-service', () => ({
  completionService: { getLatestSubmissionsForBounties: jest.fn().mockResolvedValue(new Map()) },
}));
jest.mock('../../lib/services/bounty-location-service', () => ({
  searchBountiesNearby: jest.fn().mockResolvedValue([]),
  getMyCoordinates: jest.fn().mockResolvedValue({ ok: true, coords: null }),
}));
jest.mock('../../lib/supabase', () => {
  const channel = { on: jest.fn(), subscribe: jest.fn() };
  channel.on.mockReturnValue(channel);
  channel.subscribe.mockReturnValue(channel);
  return {
    supabase: { channel: jest.fn(() => channel), removeChannel: jest.fn(() => channel) },
  };
});

import { BountyFeed } from '../../components/bounty-feed';
import { SPACING } from '../../lib/constants/accessibility';

/** The list starts this far down, under the search and filter rows. */
const LIST_TOP = 120;

async function renderFeed(format: string) {
  mockFormat = format;
  const utils = render(
    <BountyFeed activeScreen="bounty" setActiveScreen={jest.fn()} currentUserId="user-123" />
  );
  await waitFor(() => expect(utils.getByTestId('progress-carousel')).toBeTruthy());
  act(() => {
    utils
      .getByTestId('feed-list-area')
      .props.onLayout({ nativeEvent: { layout: { y: LIST_TOP } } });
  });
  const cover = (bottom: number) =>
    act(() => utils.getByTestId('progress-carousel').props.onCoverChange(bottom));
  const paddingTop = () =>
    utils.UNSAFE_root.findAll((node: any) => node.type === 'FlatList')[0].props
      .contentContainerStyle.paddingTop;
  return { cover, paddingTop };
}

describe('BountyFeed list under the progress card', () => {
  afterEach(cleanup);

  it('pads the compact list by the part of it the card covers', async () => {
    const { cover, paddingTop } = await renderFeed('compact');

    cover(180);

    expect(paddingTop()).toBe(180 - LIST_TOP + SPACING.COMPACT_GAP);
  });

  it('takes the padding away when the card is swiped off', async () => {
    const { cover, paddingTop } = await renderFeed('compact');

    cover(180);
    cover(0);

    expect(paddingTop()).toBe(0);
  });

  it('leaves the full-page layout as it is', async () => {
    const { cover, paddingTop } = await renderFeed('card');

    cover(180);

    expect(paddingTop()).toBe(0);
  });
});
