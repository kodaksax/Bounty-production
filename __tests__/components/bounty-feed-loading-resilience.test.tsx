/**
 * Regression tests for Bounty feed loading resilience.
 *
 * These tests lock in the guarantee that the feed can NEVER remain on the
 * skeleton loader indefinitely. The feed skeleton is gated on
 * `isLoadingBounties || !applicationsLoaded`, and historically the applications
 * request that clears `applicationsLoaded` had no timeout — so a hung request
 * would leave the feed stuck on the skeleton forever (especially for new users
 * / empty datasets where the bounty list itself is empty).
 *
 * The feed must always terminate in exactly one of: loaded, empty, or error.
 */

// Force a short network timeout so the resilience paths resolve quickly under
// real timers. Read at import time by lib/config/network, so it must be set
// before the component (required lazily in beforeAll) is loaded. Restored in
// afterAll so the short timeout never leaks into other suites sharing the
// worker process.
const PREV_API_TIMEOUT = process.env.API_TIMEOUT;
process.env.API_TIMEOUT = '150';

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
jest.mock('../../components/ui/skeleton-loaders', () => ({
  PostingsListSkeleton: () => require('react').createElement('View', { testID: 'skeleton' }),
}));
jest.mock('../../components/ui/empty-state', () => ({
  EmptyState: ({ title }: any) =>
    require('react').createElement('Text', { testID: 'empty-state' }, title),
}));

jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'user-123' }));
jest.mock(
  'app/hooks/useLocation',
  () => ({ useLocation: () => ({ location: null, permission: { granted: false } }) }),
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
jest.mock('../../lib/services/search-service', () => ({
  searchService: { getTrendingBounties: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: { getAll: jest.fn(), getOpenCount: jest.fn().mockResolvedValue(0) },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn() },
}));
jest.mock('../../lib/services/completion-service', () => ({
  completionService: { getLatestSubmissionsForBounties: jest.fn().mockResolvedValue(new Map()) },
}));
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
    },
  };
});

// Lazily required after env + mocks are in place.
let BountyFeed: any;
let bountyService: any;
let bountyRequestService: any;

const neverResolves = () => new Promise<never>(() => {});

const renderFeed = (activeScreen = 'bounty') =>
  render(
    React.createElement(BountyFeed, {
      activeScreen,
      setActiveScreen: jest.fn(),
      currentUserId: 'user-123',
    })
  );

describe('BountyFeed loading resilience', () => {
  beforeAll(() => {
    ({ BountyFeed } = require('../../components/bounty-feed'));
    ({ bountyService } = require('../../lib/services/bounty-service'));
    ({ bountyRequestService } = require('../../lib/services/bounty-request-service'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  afterAll(() => {
    if (PREV_API_TIMEOUT === undefined) {
      delete process.env.API_TIMEOUT;
    } else {
      process.env.API_TIMEOUT = PREV_API_TIMEOUT;
    }
  });

  it('renders bounties when the feed loads successfully', async () => {
    bountyService.getAll.mockResolvedValue([
      { id: '1', title: 'Fix my bike', amount: 50, is_for_honor: false, work_type: 'in_person' },
    ]);
    bountyRequestService.getAll.mockResolvedValue([]);

    const { getAllByTestId, queryByTestId } = renderFeed();

    await waitFor(() => {
      expect(getAllByTestId('bounty-item').length).toBeGreaterThan(0);
    });
    expect(queryByTestId('skeleton')).toBeNull();
  });

  it('keeps the newest active-bounty result when an older request resolves later', async () => {
    const pendingLoads: Array<(rows: any[]) => void> = [];
    bountyService.getAll.mockImplementation((options: any) =>
      options?.statuses
        ? new Promise(resolve => pendingLoads.push(resolve))
        : Promise.resolve([])
    );
    bountyRequestService.getAll.mockResolvedValue([]);

    const feed = renderFeed('postings');
    const props = { setActiveScreen: jest.fn(), currentUserId: 'user-123' };
    feed.rerender(React.createElement(BountyFeed, { ...props, activeScreen: 'bounty' }));
    await waitFor(() => expect(pendingLoads).toHaveLength(1));

    feed.rerender(React.createElement(BountyFeed, { ...props, activeScreen: 'postings' }));
    feed.rerender(React.createElement(BountyFeed, { ...props, activeScreen: 'bounty' }));
    await waitFor(() => expect(pendingLoads).toHaveLength(2));

    await act(async () => {
      pendingLoads[1]([{ id: 'newest', title: 'Newest bounty', status: 'open' }]);
    });
    await waitFor(() => expect(feed.getByText('Newest bounty')).toBeTruthy());

    await act(async () => {
      pendingLoads[0]([{ id: 'stale', title: 'Stale bounty', status: 'open' }]);
    });
    expect(feed.getByText('Newest bounty')).toBeTruthy();
    expect(feed.queryByText('Stale bounty')).toBeNull();
  });

  it('shows the empty state (never an infinite skeleton) for an empty dataset', async () => {
    bountyService.getAll.mockResolvedValue([]);
    bountyRequestService.getAll.mockResolvedValue([]);

    const { getByTestId, queryByTestId } = renderFeed();

    await waitFor(() => {
      expect(getByTestId('empty-state')).toBeTruthy();
    });
    expect(queryByTestId('skeleton')).toBeNull();
  });

  it('clears the skeleton even when the applications request hangs forever', async () => {
    // Empty bounty list + a never-resolving applications fetch is the classic
    // infinite-skeleton trap: without a timeout, `applicationsLoaded` would stay
    // false forever and the skeleton would persist behind the empty list.
    bountyService.getAll.mockResolvedValue([]);
    bountyRequestService.getAll.mockImplementation(neverResolves);

    const { getByTestId, queryByTestId } = renderFeed();

    await waitFor(
      () => {
        expect(getByTestId('empty-state')).toBeTruthy();
      },
      { timeout: 3000 }
    );
    expect(queryByTestId('skeleton')).toBeNull();
  });

  it('surfaces the error state when the bounties request hangs forever', async () => {
    bountyService.getAll.mockImplementation(neverResolves);
    bountyRequestService.getAll.mockResolvedValue([]);

    const { getByTestId, queryByTestId } = renderFeed();

    await waitFor(
      () => {
        // EmptyState mock renders its `title`; the error title is distinct.
        expect(getByTestId('empty-state').props.children).toBe('Unable to load bounties');
      },
      { timeout: 3000 }
    );
    expect(queryByTestId('skeleton')).toBeNull();
  });

  it('surfaces the error state even if the applications request also hangs', async () => {
    // A hung applications request must not hide a legitimate bounty-load error
    // behind the skeleton.
    bountyService.getAll.mockImplementation(neverResolves);
    bountyRequestService.getAll.mockImplementation(neverResolves);

    const { getByTestId, queryByTestId } = renderFeed();

    await waitFor(
      () => {
        expect(getByTestId('empty-state').props.children).toBe('Unable to load bounties');
      },
      { timeout: 3000 }
    );
    expect(queryByTestId('skeleton')).toBeNull();
  });
});
