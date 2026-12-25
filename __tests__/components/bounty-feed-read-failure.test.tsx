/**
 * Feed read failures (HUN-01, HUN-18, HUN-19).
 *
 *  - A failed nearby search used to resolve `[]` and render "No bounties
 *    within 25 miles of you"; it must render the load-error state.
 *  - A failed refresh with cards on screen used to be silent; it keeps the
 *    cards and says the refresh failed, with "Try again".
 *  - A failed applications lookup used to clear the applied-bounty filter
 *    (applied jobs reappeared); it keeps the last set.
 *
 * The react-native and child-component mocks are the ones
 * bounty-feed-loading-resilience.test.tsx uses.
 */
import { act, cleanup, render, waitFor } from '@testing-library/react-native';
import React from 'react';

const mockRealtimeChannel = {
  on: jest.fn(),
  subscribe: jest.fn(),
};
mockRealtimeChannel.on.mockReturnValue(mockRealtimeChannel);
mockRealtimeChannel.subscribe.mockReturnValue(mockRealtimeChannel);

const mockSupabase = {
  channel: jest.fn(() => mockRealtimeChannel),
  removeChannel: jest.fn(),
};

// --- Rich react-native mock (the global jest.setup mock lacks Animated.FlatList
// / RefreshControl / Animated.event that this component relies on). ---
jest.mock('react-native', () => {
  const ReactMock = require('react');
  const passthrough =
    (name: string) =>
    ({ children, ...props }: any) =>
      ReactMock.createElement(name, props, children);

  // Minimal FlatList that exercises ListEmptyComponent / renderItem so tests can
  // observe skeleton vs empty vs error states.
  const FlatList = ReactMock.forwardRef((props: any, _ref: any) => {
    const {
      data = [],
      renderItem,
      ListEmptyComponent,
      ListHeaderComponent,
      ListFooterComponent,
      keyExtractor,
    } = props;
    const header = ListHeaderComponent
      ? ReactMock.createElement(
          typeof ListHeaderComponent === 'function'
            ? ListHeaderComponent
            : () => ListHeaderComponent
        )
      : null;
    const footer = ListFooterComponent
      ? ReactMock.createElement(
          typeof ListFooterComponent === 'function'
            ? ListFooterComponent
            : () => ListFooterComponent
        )
      : null;
    let body: any;
    if (!data || data.length === 0) {
      body = ListEmptyComponent
        ? ReactMock.createElement(
            typeof ListEmptyComponent === 'function' ? ListEmptyComponent : () => ListEmptyComponent
          )
        : null;
    } else {
      body = data.map((item: any, index: number) =>
        ReactMock.createElement(
          ReactMock.Fragment,
          { key: keyExtractor ? keyExtractor(item, index) : index },
          renderItem ? renderItem({ item, index }) : null
        )
      );
    }
    return ReactMock.createElement('FlatList', {}, header, body, footer);
  });

  // The search row animates its focus ring on mount, so the driver methods it
  // touches have to exist here — they resolve immediately rather than tick.
  const immediate = () => ({ start: (cb?: () => void) => cb?.() });
  const Animated = {
    Value: jest.fn().mockImplementation((value: number) => ({
      _value: value,
      setValue: jest.fn(),
      interpolate: jest.fn().mockReturnValue(value),
    })),
    event: jest.fn().mockReturnValue(jest.fn()),
    createAnimatedComponent: (c: any) => c,
    timing: jest.fn(immediate),
    spring: jest.fn(immediate),
    parallel: jest.fn(immediate),
    sequence: jest.fn(immediate),
    stagger: jest.fn(immediate),
    loop: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })),
    View: passthrough('Animated.View'),
    FlatList,
  };

  return {
    Platform: { OS: 'ios', select: (obj: any) => obj.ios ?? obj.default },
    StyleSheet: { create: (s: any) => s, flatten: (s: any) => s },
    Dimensions: { get: () => ({ width: 375, height: 812 }) },
    useWindowDimensions: () => ({ width: 375, height: 812, scale: 2, fontScale: 1 }),
    // AppModal's keyboard avoidance subscribes on mount (see
    // components/ui/keyboard-avoiding); the listener never fires here.
    Keyboard: { addListener: () => ({ remove: () => {} }), dismiss: () => {} },
    Animated,
    FlatList,
    RefreshControl: passthrough('RefreshControl'),
    View: passthrough('View'),
    Text: passthrough('Text'),
    TouchableOpacity: passthrough('TouchableOpacity'),
    ScrollView: passthrough('ScrollView'),
    Alert: { alert: jest.fn() },
    // The progress cards above the feed are draggable.
    PanResponder: { create: () => ({ panHandlers: {} }) },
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

// --- Lightweight child-component + native module mocks. ---
jest.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children }: any) => require('react').createElement('View', {}, children),
}));
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }), useIsFocused: () => true }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

jest.mock('../../components/notifications/notification-bell', () => ({ NotificationBell: () => null }));
jest.mock('../../components/ui/branding-logo', () => ({ BrandingLogo: () => null }));
jest.mock('../../components/ui/wallet-balance-button', () => ({ WalletBalanceButton: () => null }));
jest.mock('../../components/bounty-compact-item', () => ({
  BountyCompactItem: ({ bounty }: any) =>
    require('react').createElement('Text', { testID: 'bounty-item' }, bounty?.title),
}));
jest.mock('../../components/bounty-grid-feed', () => ({
  BountyGridFeed: ({ bounties = [] }: any) =>
    require('react').createElement(
      'View',
      {},
      bounties.map((b: any) =>
        require('react').createElement('Text', { key: b.id, testID: 'bounty-item' }, b.title)
      )
    ),
}));
jest.mock('../../components/bounty-list-item', () => ({
  BountyListItem: ({ title }: any) =>
    require('react').createElement('Text', { testID: 'bounty-item' }, title),
}));
jest.mock('../../components/my-bounty-progress-banner', () => {
  const ReactMock = require('react');
  return {
    LARGE_TAB_HEIGHT: 0,
    MyBountyProgressCarousel: ({ items }: any) =>
      ReactMock.createElement(
        'View',
        {},
        items.map((item: any) =>
          ReactMock.createElement('Text', { key: String(item.bounty.id) }, item.bounty.title)
        )
      ),
    sortByProgress: (items: any[]) => items,
  };
});
jest.mock('../../components/bounty-feed-skeleton', () => ({
  BountyFeedSkeleton: () => require('react').createElement('View', { testID: 'skeleton' }),
}));
jest.mock('../../components/ui/empty-state', () => ({
  EmptyState: ({ title }: any) =>
    require('react').createElement('Text', { testID: 'empty-state' }, title),
}));

jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'user-123' }));
jest.mock('../../hooks/useActiveHunters', () => ({
  useActiveHunters: () => ({ count: null, radiusMiles: 30, refresh: jest.fn() }),
}));
let mockDevice: { location: any; permission: any } = { location: null, permission: { granted: false } };
jest.mock('app/hooks/useLocation', () => ({ useLocation: () => mockDevice }), { virtual: true });

jest.mock('../../lib/services/location-service', () => ({
  locationService: { calculateDistance: jest.fn().mockReturnValue(1) },
}));
jest.mock('../../lib/storage', () => ({
  storage: {
    getItem: jest.fn().mockResolvedValue(null),
    setItem: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../../lib/services/search-service', () => ({
  searchService: { getTrendingBounties: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: { getAll: jest.fn(), getOpenCount: jest.fn().mockResolvedValue(0), getById: jest.fn() },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn() },
}));
jest.mock('../../lib/services/bounty-location-service', () => ({
  searchBountiesNearby: jest.fn(),
  getMyCoordinates: jest.fn().mockResolvedValue({ ok: true, coords: null }),
}));
jest.mock('../../lib/services/completion-service', () => ({
  completionService: { getLatestSubmissionsForBounties: jest.fn().mockResolvedValue(new Map()) },
}));
jest.mock('../../lib/toast', () => ({ showToast: jest.fn(), subscribeToToasts: jest.fn(() => () => {}) }));
jest.mock('../../lib/services/monitoring', () => ({ reportError: jest.fn() }));
jest.mock('../../lib/supabase', () => {
  const channel = {
    on: jest.fn().mockReturnThis(),
    subscribe: jest.fn().mockReturnThis(),
    unsubscribe: jest.fn(),
  };
  return {
    supabase: {
      channel: jest.fn(() => channel),
      removeChannel: jest.fn(() => channel),
      functions: { invoke: jest.fn().mockResolvedValue({ data: { variant: 'control' }, error: null }) },
    },
  };
});

let BountyFeed: any;
let bountyService: any;
let bountyRequestService: any;
let searchBountiesNearby: jest.Mock;
let showToast: jest.Mock;

const BALTIMORE = { latitude: 39.29, longitude: -76.61 };
const DROPPED = {
  message: 'TypeError: Network request failed',
  details: 'TypeError: Network request failed',
  hint: '',
  code: '',
};
const open = (id: string, title: string) => ({
  id,
  title,
  amount: 50,
  is_for_honor: false,
  status: 'open',
  work_type: 'online',
  poster_id: 'poster-9',
});

function renderFeed() {
  const ref = React.createRef<any>();
  const utils = render(
    React.createElement(BountyFeed, {
      ref,
      activeScreen: 'bounty',
      setActiveScreen: jest.fn(),
      currentUserId: 'user-123',
    })
  );
  return { ...utils, ref };
}

const shownTitles = (q: { queryAllByTestId: (id: string) => any[] }) =>
  q.queryAllByTestId('bounty-item').map((n) => n.props.children);

describe('BountyFeed read failures', () => {
  beforeAll(() => {
    ({ BountyFeed } = require('../../components/bounty-feed'));
    ({ bountyService } = require('../../lib/services/bounty-service'));
    ({ bountyRequestService } = require('../../lib/services/bounty-request-service'));
    ({ searchBountiesNearby } = require('../../lib/services/bounty-location-service'));
    ({ showToast } = require('../../lib/toast'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockDevice = { location: null, permission: { granted: false } };
    bountyService.getAll.mockResolvedValue([]);
    bountyRequestService.getAll.mockResolvedValue([]);
  });

  afterEach(() => cleanup());

  it('HUN-01: a failed nearby search is a load error, not "No bounties within 25 miles"', async () => {
    mockDevice = { location: BALTIMORE, permission: { granted: true } };
    searchBountiesNearby.mockRejectedValue(DROPPED);

    const { getByTestId, queryByText } = renderFeed();

    await waitFor(() => expect(getByTestId('empty-state').props.children).toBe('Unable to load bounties'));
    expect(searchBountiesNearby.mock.calls[0][0]).toMatchObject({ radiusMiles: 25, throwOnError: true });
    expect(queryByText(/No bounties within/)).toBeNull();
  });

  it('HUN-19: a failed refresh keeps the cards and says so, with Try again', async () => {
    bountyService.getAll.mockImplementation(async (opts: any) =>
      opts?.status === 'open' ? [open('1', 'Fix my bike'), open('2', 'Walk the dog')] : []
    );
    const feed = renderFeed();
    await waitFor(() => expect(shownTitles(feed)).toEqual(['Fix my bike', 'Walk the dog']));

    bountyService.getAll.mockImplementation(async (opts: any) => {
      if (opts?.status === 'open') throw DROPPED;
      return [];
    });
    await act(async () => {
      feed.ref.current.handleTabRepress();
    });

    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const toast = showToast.mock.calls[0][0];
    expect(toast.tone).toBe('error');
    expect(toast.message).toMatch(/Couldn't refresh bounties/);
    expect(toast.action?.label).toBe('Try again');
    expect(shownTitles(feed)).toEqual(['Fix my bike', 'Walk the dog']);
  });

  it('a failed quiet catch-up (realtime rejoin, resume) keeps the cards and shows no toast', async () => {
    // PostHog Inbox 01a25afa-3557-79bd-b91b-d86b14d7b7ec: the feed stays
    // mounted behind other tabs, so this toast landed on the profile or a
    // posting the person was looking at, for a refresh they never asked for.
    bountyService.getAll.mockImplementation(async (opts: any) =>
      opts?.status === 'open' ? [open('1', 'Fix my bike'), open('2', 'Walk the dog')] : []
    );
    const feed = renderFeed();
    await waitFor(() => expect(shownTitles(feed)).toEqual(['Fix my bike', 'Walk the dog']));

    const { supabase } = require('../../lib/supabase');
    const systemCall = supabase.channel().on.mock.calls.find((c: any[]) => c[0] === 'system');
    expect(systemCall).toBeTruthy();
    const onSystem = systemCall[2];

    bountyService.getAll.mockImplementation(async (opts: any) => {
      if (opts?.status === 'open') throw DROPPED;
      return [];
    });
    const callsBefore = bountyService.getAll.mock.calls.length;
    await act(async () => {
      onSystem({ extension: 'postgres_changes', status: 'ok' });
    });

    await waitFor(() => expect(bountyService.getAll.mock.calls.length).toBeGreaterThan(callsBefore));
    await waitFor(() => {
      const { reportError } = require('../../lib/services/monitoring');
      expect(reportError).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'feed.refresh' }),
        expect.objectContaining({ screen: 'bounty_feed' })
      );
    });
    expect(showToast).not.toHaveBeenCalled();
    expect(shownTitles(feed)).toEqual(['Fix my bike', 'Walk the dog']);
  });

  it('HUN-18: a failed applications lookup keeps applied bounties filtered out', async () => {
    bountyService.getAll.mockImplementation(async (opts: any) =>
      opts?.status === 'open' ? [open('1', 'Fix my bike'), open('2', 'Walk the dog')] : []
    );
    bountyRequestService.getAll.mockResolvedValue([{ id: 'r1', bounty_id: '1', status: 'pending' }]);
    const feed = renderFeed();
    await waitFor(() => expect(shownTitles(feed)).toEqual(['Walk the dog']));
    expect(bountyRequestService.getAll).toHaveBeenCalledWith(expect.objectContaining({ throwOnError: true }));

    bountyRequestService.getAll.mockRejectedValue(DROPPED);
    await act(async () => {
      feed.ref.current.handleTabRepress();
    });
    await waitFor(() => expect(bountyRequestService.getAll.mock.calls.length).toBeGreaterThan(1));
    // Let the failed lookup settle, then check the filter is still applied.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(shownTitles(feed)).toEqual(['Walk the dog']);
  });
});
