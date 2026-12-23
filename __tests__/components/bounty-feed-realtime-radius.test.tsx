/**
 * Realtime INSERTs under a radius (SBA-02 local default, or a picked radius).
 *
 * A matching insert renders from the realtime payload in the same tick, with
 * no network read first; the poster's avatar is filled in afterwards. Only a
 * payload Realtime trimmed (no title) is read back with getById.
 *
 * The feed used to show every new bounty under a radius as a "New bounties"
 * pill, because the INSERT payload carries no distance. The feed now runs the
 * check search_bounties_nearby runs: an online job, or an in-person bounty
 * whose approximate point is inside the radius, renders live; one outside the
 * radius stays out; one with no known distance still gets the pill.
 */
import { act, cleanup, render, waitFor } from '@testing-library/react-native';
import React from 'react';


/** The feed list's latest props, so a test can scroll or refresh it. */
const mockListProps: { current: any } = { current: null };
/** Card mounts by title: an in-place change must not add one. */
const mockMounts: string[] = [];
const mockCardProps = new Map<string, any>();
jest.mock('react-native', () => {
  const ReactMock = require('react');
  const passthrough =
    (name: string) =>
    ({ children, ...props }: any) =>
      ReactMock.createElement(name, props, children);

  // Minimal FlatList that exercises ListEmptyComponent / renderItem so tests can
  // observe skeleton vs empty vs error states.
  const FlatList = ReactMock.forwardRef((props: any, _ref: any) => {
    mockListProps.current = props;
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
  BountyListItem: (props: any) => {
    const { id, title } = props;
    mockCardProps.set(String(id), props);
    const ReactMock = require('react');
    ReactMock.useEffect(() => void mockMounts.push(String(id)), []);
    return ReactMock.createElement('Text', { testID: 'bounty-item' }, title);
  },
}));
jest.mock('../../components/bounty-feed-skeleton', () => ({
  BountyFeedSkeleton: () => require('react').createElement('View', { testID: 'skeleton' }),
}));
jest.mock('../../components/ui/empty-state', () => ({
  EmptyState: ({ title }: any) => require('react').createElement('Text', { testID: 'empty-state' }, title),
}));

jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'user-123' }));
jest.mock('../../hooks/useActiveHunters', () => ({
  useActiveHunters: () => ({ count: null, radiusMiles: 30, refresh: jest.fn() }),
}));
const BALTIMORE = { latitude: 39.29, longitude: -76.61 };
jest.mock(
  'app/hooks/useLocation',
  () => ({ useLocation: () => ({ location: BALTIMORE, permission: { granted: true } }) }),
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
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: {
    getAll: jest.fn().mockResolvedValue([]),
    getOpenCount: jest.fn().mockResolvedValue(0),
    getById: jest.fn(),
    attachPosterProfiles: jest.fn(),
    getRowsByIds: jest.fn(),
  },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../lib/services/bounty-location-service', () => ({
  searchBountiesNearby: jest.fn(),
  getMyCoordinates: jest.fn().mockResolvedValue({ ok: true, coords: null }),
}));
// Records the handlers the feed registers, so a test can deliver an INSERT
// the way Supabase would.
const realtimeHandlers: { event: string; handler: (payload: any) => void }[] = [];
// The status callbacks passed to subscribe(), so a test can drop and rejoin.
const subscribeCallbacks: ((status: string) => void)[] = [];
jest.mock('../../lib/supabase', () => {
  const channel: any = {
    on: jest.fn((type: string, config: any, handler: any) => {
      realtimeHandlers.push({ event: type === 'system' ? 'system' : config?.event, handler });
      return channel;
    }),
    subscribe: jest.fn((cb?: (status: string) => void) => {
      if (cb) subscribeCallbacks.push(cb);
      return channel;
    }),
  };
  return {
    supabase: {
      channel: jest.fn(() => channel),
      removeChannel: jest.fn(),
      functions: { invoke: jest.fn().mockResolvedValue({ data: { variant: 'control' }, error: null }) },
    },
  };
});

function emitInsert(row: Record<string, unknown>) {
  realtimeHandlers
    .filter(h => h.event === 'INSERT')
    .forEach(h => act(() => h.handler({ new: { status: 'open', poster_id: 'someone-else', ...row } })));
}

let BountyFeed: any;
let bountyService: any;
let searchBountiesNearby: jest.Mock;
let supabaseMock: any;

// The feed's page size; a full page means more may follow.
const PAGE_SIZE = 10;

// About 0.9 mi from BALTIMORE, and about 90 mi away (Philadelphia).
const NEAR = { approx_latitude: 39.3, approx_longitude: -76.62 };
const FAR = { approx_latitude: 39.95, approx_longitude: -75.17 };

const nearbyRow = (over: Record<string, unknown>) => ({
  id: 'n1',
  title: 'Loaded nearby',
  amount: 40,
  is_for_honor: false,
  status: 'open',
  work_type: 'in_person',
  description: 'Rake the leaves in the back yard',
  neighborhood: 'Hampden',
  approx_latitude: 39.31,
  approx_longitude: -76.63,
  distance_miles: 2,
  ...over,
});

const renderFeed = () =>
  render(
    React.createElement(BountyFeed, {
      activeScreen: 'bounty',
      setActiveScreen: jest.fn(),
      currentUserId: 'user-123',
    })
  );

/** Live changes after the first wait for the batch window (LIVE_BATCH_MS). */
const nextBatch = () => act(() => new Promise<void>(r => setTimeout(r, 170)));

const titles = (queryAllByTestId: any) =>
  queryAllByTestId('bounty-item').map((n: any) => n.props.children);

describe('BountyFeed realtime INSERT under a radius', () => {
  beforeAll(() => {
    ({ BountyFeed } = require('../../components/bounty-feed'));
    ({ bountyService } = require('../../lib/services/bounty-service'));
    ({ searchBountiesNearby } = require('../../lib/services/bounty-location-service'));
    ({ supabase: supabaseMock } = require('../../lib/supabase'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    realtimeHandlers.length = 0;
    subscribeCallbacks.length = 0;
    require('../../lib/utils/bounty-visibility').resetRemovedBountiesRegistry();
    mockMounts.length = 0;
    searchBountiesNearby.mockResolvedValue([nearbyRow({})]);
    bountyService.getRowsByIds.mockResolvedValue([]);
    bountyService.attachPosterProfiles.mockImplementation(async (rows: any[]) =>
      rows.map(r => ({ ...r, poster_avatar: 'https://cdn.example/avatar.png' }))
    );
    supabaseMock.functions.invoke.mockResolvedValue({ data: { variant: 'control' }, error: null });
  });

  afterEach(() => cleanup());

  const renderLoaded = async () => {
    const utils = renderFeed();
    await waitFor(() => expect(titles(utils.queryAllByTestId)).toEqual(['Loaded nearby']));
    expect(searchBountiesNearby.mock.calls[0][0]).toMatchObject({ radiusMiles: 25, includeOnline: true });
    return utils;
  };

  it('renders an in-person bounty inside the radius live, sorted by distance', async () => {
    const posted = {
      id: 'b-near',
      title: 'Posted nearby',
      amount: 30,
      work_type: 'in_person',
      description: 'Carry a couch up two floors',
      location: 'Remington',
      username: 'poster',
      ...NEAR,
    };
    const { queryAllByTestId, queryByText } = await renderLoaded();

    emitInsert(posted);

    // Same tick as the event: nothing was awaited before the row rendered.
    expect(titles(queryAllByTestId)).toEqual(['Posted nearby', 'Loaded nearby']);
    expect(bountyService.getById).not.toHaveBeenCalled();
    expect(searchBountiesNearby).toHaveBeenCalledTimes(1);
    expect(queryByText(/new bount/)).toBeNull();
  });

  it('renders an online job live, at the top', async () => {
    const posted = { id: 'b-online', title: 'Posted online', amount: 20, work_type: 'online' };
    const { queryAllByTestId, queryByText } = await renderLoaded();

    emitInsert(posted);

    expect(titles(queryAllByTestId)).toEqual(['Posted online', 'Loaded nearby']);
    expect(queryByText(/new bount/)).toBeNull();
  });

  // The cases below get a payload with no title, the way Realtime trims an
  // oversized row, so the feed reads the row back before rendering it.
  it('reads a trimmed payload back and renders the fetched row', async () => {
    bountyService.getById.mockResolvedValue({
      id: 'b-trimmed',
      title: 'Read back in full',
      status: 'open',
      work_type: 'in_person',
      ...NEAR,
    });
    const { queryAllByTestId } = await renderLoaded();

    emitInsert({ id: 'b-trimmed', work_type: 'in_person', ...NEAR });

    await waitFor(() =>
      expect(titles(queryAllByTestId)).toEqual(['Read back in full', 'Loaded nearby'])
    );
    expect(bountyService.getById).toHaveBeenCalledWith('b-trimmed');
  });

  it('keeps the pill when reading a trimmed payload back returns null', async () => {
    bountyService.getById.mockResolvedValue(null);
    const { queryAllByTestId, getByText } = await renderLoaded();

    emitInsert({
      id: 'b-missing',
      work_type: 'in_person',
      ...NEAR,
    });

    await waitFor(() => expect(getByText('1 new bounty')).toBeTruthy());
    expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
  });

  it('rechecks the fetched location and leaves an out-of-radius bounty out', async () => {
    const posted = {
      id: 'b-moved',
      work_type: 'in_person',
      ...NEAR,
    };
    bountyService.getById.mockResolvedValue({
      ...posted,
      title: 'Moved outside the radius',
      approx_latitude: FAR.approx_latitude,
      approx_longitude: FAR.approx_longitude,
      status: 'open',
    });
    const { queryAllByTestId, queryByText } = await renderLoaded();

    emitInsert(posted);
    await waitFor(() => expect(bountyService.getById).toHaveBeenCalledWith('b-moved'));
    await act(async () => {});

    expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
    expect(queryByText(/new bount/)).toBeNull();
  });

  it('shows the pill when the fetched location has become unknown', async () => {
    const posted = {
      id: 'b-location-unknown',
      work_type: 'in_person',
      ...NEAR,
    };
    bountyService.getById.mockResolvedValue({
      ...posted,
      title: 'Location no longer available',
      approx_latitude: undefined,
      approx_longitude: undefined,
      status: 'open',
    });
    const { queryAllByTestId, getByText } = await renderLoaded();

    emitInsert(posted);

    await waitFor(() => expect(getByText('1 new bounty')).toBeTruthy());
    expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
  });

  it('leaves out an in-person bounty outside the radius, with no pill', async () => {
    const { queryAllByTestId, queryByText } = await renderLoaded();

    emitInsert({ id: 'b-far', title: 'Posted far away', work_type: 'in_person', ...FAR });
    await act(async () => {});

    expect(bountyService.getById).not.toHaveBeenCalled();
    expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
    expect(queryByText(/new bount/)).toBeNull();
  });

  it('keeps the pill for an in-person bounty with no known distance', async () => {
    const { queryAllByTestId, getByText } = await renderLoaded();

    emitInsert({ id: 'b-unknown', title: 'Posted, no point', work_type: 'in_person' });

    await waitFor(() => expect(getByText('1 new bounty')).toBeTruthy());
    expect(bountyService.getById).not.toHaveBeenCalled();
    expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
  });
  it('fills in the poster avatar after the row is on screen, with one profile read', async () => {
    const { queryAllByTestId } = await renderLoaded();
    bountyService.attachPosterProfiles.mockClear(); // the first load's names

    emitInsert({ id: 'b-avatar', title: 'Needs an avatar', work_type: 'online', poster_id: 'p-9' });

    expect(titles(queryAllByTestId)).toContain('Needs an avatar');
    await waitFor(() => expect(bountyService.attachPosterProfiles).toHaveBeenCalledTimes(1));
    expect(bountyService.attachPosterProfiles.mock.calls[0][0][0]).toMatchObject({
      id: 'b-avatar',
      poster_id: 'p-9',
    });
    expect(bountyService.getById).not.toHaveBeenCalled();
  });

  it('reuses a loaded row by the same poster instead of reading the profile', async () => {
    searchBountiesNearby.mockResolvedValue([
      nearbyRow({ poster_id: 'p-known', avatar: 'https://cdn.example/known.png' }),
    ]);
    const { queryAllByTestId } = await renderLoaded();
    bountyService.attachPosterProfiles.mockClear(); // the first load's names

    emitInsert({ id: 'b-same', title: 'Same poster', work_type: 'online', poster_id: 'p-known' });
    await act(async () => {});

    expect(titles(queryAllByTestId)).toContain('Same poster');
    expect(bountyService.attachPosterProfiles).not.toHaveBeenCalled();
  });

  it('shows a live insert in the ranking test arm before the next ranking returns', async () => {
    supabaseMock.functions.invoke.mockResolvedValueOnce({
      data: {
        variant: 'test',
        sections: { main: [{ id: 'n1', rank_score: 1 }], dormant: [], honor: [] },
      },
      error: null,
    });
    const { queryAllByTestId } = await renderLoaded();
    await waitFor(() => expect(supabaseMock.functions.invoke).toHaveBeenCalledTimes(1));
    await act(async () => {});
    // The re-rank for the new row never answers, as on a slow edge function.
    supabaseMock.functions.invoke.mockReturnValue(new Promise(() => {}));

    emitInsert({ id: 'b-ranked', title: 'Not ranked yet', work_type: 'online' });

    expect(titles(queryAllByTestId)).toEqual(['Not ranked yet', 'Loaded nearby']);
  });

  it('reloads page one when the channel rejoins after a drop', async () => {
    await renderLoaded();
    expect(subscribeCallbacks.length).toBeGreaterThan(0);
    const status = (s: string) => act(() => subscribeCallbacks.forEach(cb => cb(s)));

    status('SUBSCRIBED');
    expect(searchBountiesNearby).toHaveBeenCalledTimes(1);

    status('CHANNEL_ERROR');
    status('SUBSCRIBED');
    await waitFor(() => expect(searchBountiesNearby).toHaveBeenCalledTimes(2));
    expect(searchBountiesNearby.mock.calls[1][0]).toMatchObject({ offset: 0 });
  });
  it('reports how long each new bounty took to arrive, and what the feed did with it', async () => {
    const { analyticsService } = require('../../lib/services/analytics-service');
    const track = jest.spyOn(analyticsService, 'trackEvent').mockResolvedValue(undefined);
    await renderLoaded();
    const events = () =>
      track.mock.calls.filter(([name]: any[]) => name === 'feed_realtime_insert_received');

    const createdAt = new Date(Date.now() - 1500).toISOString();
    emitInsert({ id: 'b-timed', title: 'Timed', work_type: 'online', created_at: createdAt });
    emitInsert({ id: 'b-far-timed', title: 'Far', work_type: 'in_person', ...FAR });
    await nextBatch();

    expect(events()).toHaveLength(2);
    const [rendered, far] = events().map(([, props]: any[]) => props);
    expect(rendered).toMatchObject({ outcome: 'rendered', radius_miles: 25, is_own: false });
    expect(rendered.latency_ms).toBeGreaterThanOrEqual(1500);
    expect(rendered.latency_ms).toBeLessThan(10000);
    expect(far).toMatchObject({ outcome: 'out_of_radius', latency_ms: undefined });
    track.mockRestore();
  });
  // Regression: an online "Walk my dog" with no location or timing is both
  // distance-less and "Limited details", so the sort put it at the very bottom.
  it('keeps a just-posted bounty on top even when it is incomplete and has no distance', async () => {
    searchBountiesNearby.mockResolvedValue([
      nearbyRow({ id: 'n1', title: 'Close one', distance_miles: 1 }),
      nearbyRow({ id: 'n2', title: 'Further one', distance_miles: 9 }),
    ]);
    const utils = renderFeed();
    await waitFor(() =>
      expect(titles(utils.queryAllByTestId)).toEqual(['Close one', 'Further one'])
    );

    emitInsert({
      id: 'b-dog',
      title: 'Walk my dog',
      amount: 20,
      work_type: 'online',
      description: 'Walk my dog around the block twice',
      created_at: new Date().toISOString(),
    });
    emitInsert({ id: 'b-newer', title: 'Newer post', work_type: 'online' });
    await nextBatch();

    expect(titles(utils.queryAllByTestId)).toEqual([
      'Newer post',
      'Walk my dog',
      'Close one',
      'Further one',
    ]);
  });

  it('a reconnect leaves live arrivals where they are; pull-to-refresh sorts them normally', async () => {
    const { queryAllByTestId } = await renderLoaded();
    emitInsert({ id: 'b-dog', title: 'Walk my dog', work_type: 'online' });
    expect(titles(queryAllByTestId)).toEqual(['Walk my dog', 'Loaded nearby']);

    // The server returns the dog post with no distance, after the row with one.
    searchBountiesNearby.mockResolvedValue([
      nearbyRow({}),
      nearbyRow({ id: 'b-dog', title: 'Walk my dog', work_type: 'online', distance_miles: null }),
    ]);
    act(() => subscribeCallbacks.forEach(cb => cb('CHANNEL_ERROR')));
    act(() => subscribeCallbacks.forEach(cb => cb('SUBSCRIBED')));
    await waitFor(() => expect(searchBountiesNearby).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(titles(queryAllByTestId)).toEqual(['Walk my dog', 'Loaded nearby']);

    await act(async () => mockListProps.current.refreshControl.props.onRefresh());
    expect(titles(queryAllByTestId)).toEqual(['Loaded nearby', 'Walk my dog']);
  });

  // #1153: the grid's "N active" badge kept its old number while bounties
  // came and went live. It now counts again after a live arrival or
  // departure: once per window, however many changes land in it.
  describe('the open count', () => {
    const emit = (event: string, payload: any) =>
      realtimeHandlers
        .filter(h => h.event === event)
        .forEach(h => act(() => h.handler(payload)));
    /** Past the count window (LIVE_COUNT_REFRESH_MS). */
    const pastCountWindow = () => act(() => new Promise<void>(r => setTimeout(r, 1100)));

    it('counts again once after a burst of arrivals and departures', async () => {
      await renderLoaded();
      await waitFor(() => expect(bountyService.getOpenCount).toHaveBeenCalled());
      const before = bountyService.getOpenCount.mock.calls.length;
      bountyService.getOpenCount.mockResolvedValue(7);

      emitInsert({ id: 'b-new', title: 'Posted', work_type: 'online' });
      emit('DELETE', { old: { id: 'gone' } });
      emit('UPDATE', { new: { ...nearbyRow({}), status: 'in_progress' } });
      expect(bountyService.getOpenCount).toHaveBeenCalledTimes(before);

      await pastCountWindow();
      expect(bountyService.getOpenCount).toHaveBeenCalledTimes(before + 1);
      // Same category and test setting as the first count.
      expect(bountyService.getOpenCount.mock.calls[before][0]).toEqual(
        bountyService.getOpenCount.mock.calls[0][0]
      );
    });

    it('does not count again for an edit to a loaded open bounty', async () => {
      await renderLoaded();
      await waitFor(() => expect(bountyService.getOpenCount).toHaveBeenCalled());
      const before = bountyService.getOpenCount.mock.calls.length;

      emit('UPDATE', { new: { ...nearbyRow({}), title: 'Rake the leaves, front too' } });
      await pastCountWindow();
      expect(bountyService.getOpenCount).toHaveBeenCalledTimes(before);
    });

    it('stops counting once the feed is closed', async () => {
      const { unmount } = await renderLoaded();
      await waitFor(() => expect(bountyService.getOpenCount).toHaveBeenCalled());
      const before = bountyService.getOpenCount.mock.calls.length;

      emitInsert({ id: 'b-late', title: 'Posted late', work_type: 'online' });
      unmount();
      await pastCountWindow();
      expect(bountyService.getOpenCount).toHaveBeenCalledTimes(before);
    });
  });

  describe('staying in step with other devices', () => {
    const emitUpdate = (row: Record<string, unknown>) =>
      realtimeHandlers
        .filter(h => h.event === 'UPDATE')
        .forEach(h => act(() => h.handler({ new: { status: 'open', poster_id: 'someone-else', ...row } })));
    const rejoin = () => {
      act(() => subscribeCallbacks.forEach(cb => cb('CHANNEL_ERROR')));
      act(() => subscribeCallbacks.forEach(cb => cb('SUBSCRIBED')));
    };
    /** The next reload stays in flight until the returned function is called. */
    const holdNextLoad = () => {
      let resolve!: (rows: any[]) => void;
      searchBountiesNearby.mockImplementationOnce(() => new Promise(r => (resolve = r)));
      return async (rows: any[]) => act(async () => resolve(rows));
    };

    it('keeps a bounty posted while a reload was in flight', async () => {
      const { queryAllByTestId } = await renderLoaded();
      const finish = holdNextLoad();
      rejoin();
      emitInsert({ id: 'b-mid', title: 'Posted mid-load', work_type: 'online' });
      // This page was read before the post was committed.
      await finish([nearbyRow({})]);
      expect(titles(queryAllByTestId)).toEqual(['Posted mid-load', 'Loaded nearby']);
    });

    it('keeps an edit that arrived while a reload was in flight', async () => {
      const { queryAllByTestId } = await renderLoaded();
      const finish = holdNextLoad();
      rejoin();
      emitUpdate({ id: 'n1', title: 'Edited title', work_type: 'in_person', ...NEAR });
      await finish([nearbyRow({})]);
      expect(titles(queryAllByTestId)).toEqual(['Edited title']);
    });

    const listening = () =>
      act(() =>
        realtimeHandlers
          .filter(h => h.event === 'system')
          .forEach(h => h.handler({ extension: 'postgres_changes', status: 'ok' }))
      );

    it('picks up what was posted between the first read and the server listening', async () => {
      const { queryAllByTestId, queryByTestId } = await renderLoaded();
      searchBountiesNearby.mockResolvedValue([nearbyRow({}), nearbyRow({ id: 'gap', title: 'In the gap' })]);
      listening();
      expect(queryByTestId('skeleton')).toBeNull();
      await waitFor(() => expect(titles(queryAllByTestId)).toContain('In the gap'));
    });

    it('does not cut short a load that is already on its way', async () => {
      const { queryAllByTestId } = await renderLoaded();
      const finish = holdNextLoad();
      rejoin();
      listening();
      const calls = searchBountiesNearby.mock.calls.length;
      searchBountiesNearby.mockResolvedValue([nearbyRow({ title: 'Caught up' })]);
      await finish([nearbyRow({})]);
      await waitFor(() => expect(titles(queryAllByTestId)).toEqual(['Caught up']));
      expect(searchBountiesNearby).toHaveBeenCalledTimes(calls + 1);
    });

    it('a slow older load cannot replace a newer one', async () => {
      const { queryAllByTestId } = await renderLoaded();
      const finishOld = holdNextLoad();
      rejoin();
      const finishNew = holdNextLoad();
      rejoin();
      await finishNew([nearbyRow({ id: 'new', title: 'From the newer load' })]);
      await finishOld([nearbyRow({ id: 'old', title: 'From the older load' })]);
      expect(titles(queryAllByTestId)).toEqual(['From the newer load']);
    });

    it('drops a claimed bounty and brings it back when it reopens', async () => {
      const { queryAllByTestId } = await renderLoaded();
      const row = {
        id: 'n1',
        title: 'Loaded nearby',
        description: 'Rake the leaves',
        work_type: 'in_person',
        ...NEAR,
      };
      emitUpdate({ ...row, status: 'in_progress' });
      expect(titles(queryAllByTestId)).toEqual([]);
      emitUpdate(row);
      await nextBatch();
      expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
      emitUpdate(row); // delivered twice
      await nextBatch();
      expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
    });

    it('applies an edit that lands in the same tick as the insert', async () => {
      const { queryAllByTestId } = await renderLoaded();
      const handler = (event: string) => realtimeHandlers.find(h => h.event === event)!.handler;
      const row = { id: 'b-fast', title: 'First title', status: 'open', work_type: 'online' };
      act(() => {
        handler('INSERT')({ new: row });
        handler('UPDATE')({ new: { ...row, title: 'Second title' } });
      });
      await nextBatch();
      expect(titles(queryAllByTestId)).toEqual(['Second title', 'Loaded nearby']);
    });

    it('does not reopen into the feed what the filters exclude', async () => {
      const { queryAllByTestId } = await renderLoaded();
      emitUpdate({ id: 'far', title: 'Reopened far away', work_type: 'in_person', ...FAR });
      emitUpdate({ id: 'test', title: 'Reopened test bounty', work_type: 'online', is_test: true });
      emitUpdate({ id: 'nowhere', title: 'No known point', work_type: 'in_person' });
      await nextBatch();
      expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
    });

    it('an edit to a bounty further down than loaded does not jump it to the top', async () => {
      searchBountiesNearby.mockResolvedValue(
        Array.from({ length: PAGE_SIZE }, (_, i) => nearbyRow({ id: `p${i}`, title: `Row ${i}` }))
      );
      const { queryAllByTestId } = renderFeed();
      await waitFor(() => expect(titles(queryAllByTestId)).toHaveLength(PAGE_SIZE));
      emitUpdate({ id: 'page-2', title: 'On the next page', work_type: 'online' });
      expect(titles(queryAllByTestId)).not.toContain('On the next page');
    });
  });

  describe('a calm board', () => {
    const scrollTo = (y: number) =>
      act(() => mockListProps.current.onScroll({ nativeEvent: { contentOffset: { y } } }));
    const accents = (q: any) => q('live-accent').length;
    const update = (row: Record<string, unknown>) =>
      realtimeHandlers
        .filter(h => h.event === 'UPDATE')
        .forEach(h => act(() => h.handler({ new: { status: 'open', poster_id: 'x', ...row } })));

    it('a burst lands as one change after the first, in order, without remounting a card', async () => {
      const { queryAllByTestId } = await renderLoaded();
      const count = () => titles(queryAllByTestId).length;
      for (let i = 0; i < 8; i++) emitInsert({ id: `burst-${i}`, title: `B${i}`, work_type: 'online' });
      expect(count()).toBe(2); // the first shows at once
      await nextBatch();
      expect(titles(queryAllByTestId)).toEqual([
        ...['B7', 'B6', 'B5', 'B4', 'B3', 'B2', 'B1', 'B0'],
        'Loaded nearby',
      ]);
      expect(new Set(mockMounts).size).toBe(mockMounts.length);
    });

    it('an arrival changes no prop of the cards already there, and their position stays right', async () => {
      await renderLoaded();
      // The first load's ranking reply also reaches the card; let it land.
      await waitFor(() => expect(mockCardProps.get('n1').rankingVariant).toBe('control'));
      const before = { ...mockCardProps.get('n1') };
      expect(before.getPosition('n1')).toBe(0);
      emitInsert({ id: 'b-top', title: 'New', work_type: 'online' });
      expect(mockCardProps.get('n1')).toEqual(before);
      expect(before.getPosition('n1')).toBe(1);
    });

    it("an edit never replaces the poster's name with the stored placeholder", async () => {
      searchBountiesNearby.mockResolvedValue([nearbyRow({ username: 'dana' })]);
      const { queryAllByTestId } = await renderLoaded();
      update({ id: 'n1', title: 'New title', username: '@user_unknown', work_type: 'in_person', ...NEAR });
      expect(titles(queryAllByTestId)).toEqual(['New title']);
      expect(mockCardProps.get('n1').username).toBe('dana');
    });

    it('an update keeps the same card', async () => {
      const { queryAllByTestId } = await renderLoaded();
      update({ id: 'n1', title: 'New title', amount: 40, work_type: 'in_person', ...NEAR });
      expect(titles(queryAllByTestId)).toEqual(['New title']);
      expect(mockMounts).toEqual(['n1']);
    });

    it('holds the position and offers the pill only when scrolled down', async () => {
      const { queryByText, getByText } = await renderLoaded();
      expect(mockListProps.current.maintainVisibleContentPosition).toBeUndefined();
      emitInsert({ id: 'at-top', title: 'Seen', work_type: 'online' });
      await nextBatch();
      expect(queryByText(/new bount/)).toBeNull();

      scrollTo(900);
      expect(mockListProps.current.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 });
      emitInsert({ id: 'below', title: 'Unseen', work_type: 'online' });
      await nextBatch();
      expect(getByText('1 new bounty')).toBeTruthy();
      expect(searchBountiesNearby).toHaveBeenCalledTimes(1); // no reload

      scrollTo(0);
      expect(queryByText(/new bount/)).toBeNull();
    });

    it('a reconnect re-reads every loaded row, with no skeleton and no accents', async () => {
      const rows = (from: number, n: number) =>
        Array.from({ length: n }, (_, i) => nearbyRow({ id: `r${from + i}`, title: `R${from + i}` }));
      searchBountiesNearby.mockResolvedValueOnce(rows(0, PAGE_SIZE));
      const { queryAllByTestId, queryByTestId } = renderFeed();
      await waitFor(() => expect(titles(queryAllByTestId)).toHaveLength(PAGE_SIZE));
      searchBountiesNearby.mockResolvedValueOnce(rows(PAGE_SIZE, PAGE_SIZE));
      await act(async () => mockListProps.current.onEndReached());
      expect(titles(queryAllByTestId)).toHaveLength(2 * PAGE_SIZE);

      searchBountiesNearby.mockResolvedValueOnce(rows(0, 2 * PAGE_SIZE));
      const mounted = mockMounts.length;
      act(() => subscribeCallbacks.forEach(cb => cb('CHANNEL_ERROR')));
      act(() => subscribeCallbacks.forEach(cb => cb('SUBSCRIBED')));
      expect(queryByTestId('skeleton')).toBeNull();
      await act(async () => {});
      expect(searchBountiesNearby.mock.lastCall[0]).toMatchObject({ offset: 0, limit: 2 * PAGE_SIZE });
      expect(titles(queryAllByTestId)).toHaveLength(2 * PAGE_SIZE);
      expect(mockMounts).toHaveLength(mounted);
      expect(accents(queryAllByTestId)).toBe(0);
    });

    it('an empty board stays "empty" through a reconnect instead of flashing a skeleton', async () => {
      searchBountiesNearby.mockResolvedValue([]);
      const { queryByTestId, getByText } = renderFeed();
      await waitFor(() => expect(getByText(/No bounties within 25 miles/)).toBeTruthy());
      act(() => subscribeCallbacks.forEach(cb => cb('CHANNEL_ERROR')));
      act(() => subscribeCallbacks.forEach(cb => cb('SUBSCRIBED')));
      expect(queryByTestId('skeleton')).toBeNull();
      await act(async () => {});
    });
  });

  describe('edits made on another device', () => {
    const at = (second: number) => `2026-12-15T18:00:${String(second).padStart(2, '0')}.000001+00:00`;
    const row = (over: Record<string, unknown> = {}): Record<string, any> =>
      nearbyRow({
        poster_id: 'poster-1',
        username: 'dana',
        poster_avatar: undefined,
        avatar: 'old.png',
        updated_at: at(1),
        schedule_type: 'flexible',
        category: 'labor',
        location: 'Baltimore, MD',
        ...over,
      });
    /** A Realtime UPDATE: the stored row, without the fields only a read adds. `undefined` = left out. */
    const edit = (over: Record<string, unknown>, errors?: string[]) => {
      const { distance_miles: _d, poster_avatar: _a, ...record } = row({ updated_at: at(2), ...over });
      realtimeHandlers
        .filter(h => h.event === 'UPDATE')
        .forEach(h => act(() => h.handler({ new: JSON.parse(JSON.stringify(record)), errors })));
    };
    const shown = (id = 'n1') => mockCardProps.get(id);
    /** The database's answer to a read by id. */
    const database = (...rows: any[]) =>
      bountyService.getRowsByIds.mockImplementation(async (ids: any[]) =>
        rows.filter(r => ids.map(String).includes(String(r.id)))
      );
    const open = async (...rows: any[]) => {
      searchBountiesNearby.mockResolvedValue(rows);
      database(...rows);
      const utils = renderFeed();
      await waitFor(() => expect(titles(utils.queryAllByTestId)).toHaveLength(rows.length));
      return utils;
    };

    it('updates every field a card shows, on the same card', async () => {
      await open(row());
      edit({
        title: 'New title',
        amount: 75,
        description: 'Rake both yards and bag the leaves',
        category: 'delivery',
        location: 'Towson, MD',
        neighborhood: 'Towson',
        ...NEAR,
        schedule_type: 'scheduled',
        start_date: '2027-01-04T15:00:00+00:00',
        end_date: '2027-01-04T17:00:00+00:00',
        duration_minutes: 90,
        is_time_sensitive: true,
        is_for_honor: true,
      });
      expect(shown()).toMatchObject({
        title: 'New title',
        price: 75,
        description: 'Rake both yards and bag the leaves',
        category: 'delivery',
        location: 'Towson, MD',
        schedule_type: 'scheduled',
        start_date: '2027-01-04T15:00:00+00:00',
        end_date: '2027-01-04T17:00:00+00:00',
        duration_minutes: 90,
        is_time_sensitive: true,
        isForHonor: true,
        username: 'dana',
      });
      // The distance follows the new point, not the one the search returned.
      expect(shown().distance).toBeLessThan(1.5);
      expect(mockMounts).toEqual(['n1']);
    });

    it('a late event cannot put an older version back; the database settles it', async () => {
      await open(row());
      edit({ title: 'Second edit', amount: 60, updated_at: at(3) });
      database(row({ title: 'Second edit', amount: 60, updated_at: at(3) }));
      bountyService.getRowsByIds.mockClear();
      edit({ title: 'First edit', amount: 50, updated_at: at(2) });
      await nextBatch();
      expect(shown()).toMatchObject({ title: 'Second edit', price: 60 });
      expect(bountyService.getRowsByIds).toHaveBeenCalledWith(['n1']);
    });

    // updated_at is when a write's transaction began, so of two overlapping
    // writes the one that landed last can carry the earlier time.
    it('trusts the database over the timestamps when two writes overlapped', async () => {
      await open(row());
      edit({ title: 'Began later, landed first', updated_at: at(5) });
      database(row({ title: 'Began earlier, landed last', updated_at: at(4) }));
      edit({ title: 'Began earlier, landed last', updated_at: at(4) });
      await nextBatch();
      await waitFor(() => expect(shown().title).toBe('Began earlier, landed last'));
    });

    it('a burst of edits ends on the last one', async () => {
      await open(row());
      for (let i = 2; i < 12; i++) edit({ title: `Edit ${i}`, amount: i, updated_at: at(i) });
      await nextBatch();
      expect(shown()).toMatchObject({ title: 'Edit 11', price: 11 });
    });

    it('keeps long text that an event leaves out because it did not change', async () => {
      await open(row({ description: 'A very long description' }));
      edit({ title: 'New title', description: undefined });
      expect(shown()).toMatchObject({ title: 'New title', description: 'A very long description' });
    });

    it('reads an oversized record back instead of showing part of it', async () => {
      await open(row());
      database(row({ title: 'Whole', description: 'The new text', updated_at: at(2) }));
      edit({ title: 'Whole', description: undefined }, ['Error 413: Payload Too Large']);
      expect(shown().title).toBe('Loaded nearby');
      await waitFor(() =>
        expect(shown()).toMatchObject({ title: 'Whole', description: 'The new text' })
      );
    });

    it('a bounty that can no longer be read leaves the board', async () => {
      const { queryAllByTestId } = await open(row());
      database();
      edit({ title: 'x' }, ['Error 413: Payload Too Large']);
      await waitFor(() => expect(titles(queryAllByTestId)).toEqual([]));
    });

    it("a poster's new name and photo reach all their cards, from one profile read", async () => {
      await open(
        row({ avatar: 'old.png' }),
        row({ id: 'n2', title: 'Other job', avatar: 'old.png' })
      );
      bountyService.attachPosterProfiles.mockImplementation(async (rows: any[]) =>
        rows.map(r => ({ ...r, username: 'dana.k', poster_avatar: 'new.png' }))
      );
      edit({ username: 'dana.k', avatar: 'new.png' });
      edit({ id: 'n2', title: 'Other job', username: 'dana.k', avatar: 'new.png' });
      await nextBatch();
      await nextBatch();
      expect(shown('n1')).toMatchObject({ username: 'dana.k', poster_avatar: 'new.png' });
      expect(shown('n2')).toMatchObject({ username: 'dana.k', poster_avatar: 'new.png' });
      // The first load's names, then one or two for both cards' changes.
      expect(bountyService.attachPosterProfiles.mock.calls.length).toBeLessThanOrEqual(3);
    });

    it('never shows the copied name when the profile says otherwise', async () => {
      await open(row());
      bountyService.attachPosterProfiles.mockImplementation(async (rows: any[]) =>
        rows.map(r => ({ ...r, username: 'dana' }))
      );
      edit({ title: 'New title', username: 'an_old_name' });
      expect(shown().username).toBe('dana');
      await nextBatch();
      await nextBatch();
      expect(shown()).toMatchObject({ title: 'New title', username: 'dana' });
    });

    it('moved out of the radius, it leaves; moved back, it returns', async () => {
      const { queryAllByTestId } = await open(row());
      edit({ ...FAR, location: 'Philadelphia, PA' });
      expect(titles(queryAllByTestId)).toEqual([]);
      edit({ ...NEAR, updated_at: at(3) });
      await nextBatch();
      expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
    });

    it('an address with no map point leaves a radius feed, as it leaves the search', async () => {
      const { queryAllByTestId } = await open(row());
      edit({ approx_latitude: null, approx_longitude: null, location: 'Annapolis, MD' });
      expect(titles(queryAllByTestId)).toEqual([]);
    });

    it('a bounty that moves nearer than one on screen joins the feed', async () => {
      const rows = Array.from({ length: PAGE_SIZE }, (_, i) =>
        row({ id: `p${i}`, title: `Row ${i}`, distance_miles: 5 + i })
      );
      const { queryAllByTestId } = await open(...rows);
      edit({ id: 'moved', title: 'Moved nearer', ...NEAR });
      await nextBatch();
      expect(titles(queryAllByTestId)).toContain('Moved nearer');
    });

    it('an edited card keeps its place until the next refresh', async () => {
      const near = row({ id: 'a', title: 'A', distance_miles: 1 });
      const far = row({ id: 'b', title: 'B', distance_miles: 9 });
      const { queryAllByTestId } = await open(near, far);
      expect(titles(queryAllByTestId)).toEqual(['A', 'B']);
      // Now without a description, and further away: both would sink it.
      edit({ id: 'a', title: 'A edited', description: '', approx_latitude: 39.5, approx_longitude: -76.6 });
      expect(titles(queryAllByTestId)).toEqual(['A edited', 'B']);
      expect(shown('a').incomplete).toBe(true);

      const after = [far, row({ id: 'a', title: 'A edited', description: '', distance_miles: 14 })];
      searchBountiesNearby.mockResolvedValue(after);
      database(...after);
      await act(async () => mockListProps.current.refreshControl.props.onRefresh());
      expect(titles(queryAllByTestId)).toEqual(['B', 'A edited']);
    });

    it('with "Highest pay" on, a changed reward moves the card at once', async () => {
      const { queryAllByTestId, getByTestId } = await open(
        row({ id: 'a', title: 'A', amount: 50 }),
        row({ id: 'b', title: 'B', amount: 20 })
      );
      act(() => getByTestId('feed-highest-pay-sort').props.onPress());
      expect(titles(queryAllByTestId)).toEqual(['A', 'B']);
      edit({ id: 'b', title: 'B', amount: 90 });
      expect(titles(queryAllByTestId)).toEqual(['B', 'A']);
    });

    it('a category edit leaves the category it was filtered by', async () => {
      const { queryAllByTestId, getAllByLabelText } = await open(row());
      act(() => getAllByLabelText(/Filter by Labor/)[0].props.onPress());
      expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
      edit({ category: 'design' });
      expect(titles(queryAllByTestId)).toEqual([]);
    });

    it('marks the card for a location or schedule edit, and not for a rename', async () => {
      const { queryAllByTestId } = await open(row(), row({ id: 'n2', title: 'Two' }));
      const { liveCue } = require('../../components/ui/live-motion');
      expect(liveCue).toBeTruthy();
      const { Animated } = require('react-native');
      const runs = () => Animated.parallel.mock.calls.length;
      const before = runs();
      edit({ location: 'Towson, MD', neighborhood: 'Towson' });
      expect(runs()).toBe(before + 1);
      edit({ id: 'n2', title: 'Two', start_date: '2027-02-01T10:00:00+00:00' });
      await nextBatch();
      expect(runs()).toBe(before + 2);
      expect(titles(queryAllByTestId)).toHaveLength(2);
    });

    it('fills in what the radius search leaves out, so a scheduled job is not "Limited details"', async () => {
      const full = row();
      searchBountiesNearby.mockResolvedValue([nearbyRow({ username: 'dana' })]);
      database(full);
      const utils = renderFeed();
      await waitFor(() => expect(titles(utils.queryAllByTestId)).toEqual(['Loaded nearby']));
      expect(shown()).toMatchObject({ incomplete: false, schedule_type: 'flexible' });
    });

    it("shows posters' real names, not the copy the radius search returns", async () => {
      searchBountiesNearby.mockResolvedValue([nearbyRow({ username: '@user_unknown', poster_id: 'p1' })]);
      bountyService.attachPosterProfiles.mockImplementation(async (rows: any[]) =>
        rows.map(r => ({ ...r, username: 'dana', poster_avatar: null }))
      );
      await renderLoaded();
      expect(shown()).toMatchObject({ username: 'dana', poster_avatar: null });
    });

    it('still shows the nearby rows when that second read fails', async () => {
      bountyService.getRowsByIds.mockRejectedValue(new Error('offline'));
      const { queryAllByTestId } = await renderLoaded();
      expect(titles(queryAllByTestId)).toEqual(['Loaded nearby']);
    });

    it('keeps a card while its detail sheet is open, with the latest details', async () => {
      const { useMarkBountyDetailOpen } = require('../../hooks/useOpenBountyDetail');
      const Sheet = () => {
        useMarkBountyDetailOpen();
        return null;
      };
      const { queryAllByTestId } = await open(row(), row({ id: 'n2', title: 'Two' }));
      const sheet = render(React.createElement(Sheet));
      edit({ id: 'n2', title: 'Two, edited' });
      edit({ status: 'in_progress', updated_at: at(3) });
      emitInsert({ id: 'fresh', title: 'Just posted', work_type: 'online' });
      await nextBatch();
      expect(titles(queryAllByTestId)).toEqual(['Loaded nearby', 'Two, edited']);
      sheet.unmount();
      await waitFor(() =>
        expect(titles(queryAllByTestId)).toEqual(['Just posted', 'Two, edited'])
      );
    });
  });
});
