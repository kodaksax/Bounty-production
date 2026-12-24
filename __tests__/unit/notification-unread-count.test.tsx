/**
 * The bell's number (#1193).
 *
 *  - It counts what the list shows: an archived row is out of the list, so
 *    nothing could clear it.
 *  - The list loads the newest 50. Past that the number came from the page or
 *    from the server, whichever answered last; now a full page asks the server.
 *  - When a notice is cleared elsewhere (reading a chat does it in the
 *    database), the bell and the app icon follow together.
 */
import React from 'react';
import { act, render, waitFor } from '@testing-library/react-native';
import { AppState, Text } from 'react-native';

let mockRows: { id: string; read: boolean; archived?: boolean }[] = [];
const mockSync = jest.fn(() => Promise.resolve(0));
let mockLive: (() => void) | null = null;

jest.mock('expo-notifications', () => ({ getLastNotificationResponseAsync: () => Promise.resolve(null) }));
const mockRouter = { push: jest.fn(), replace: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('../../lib/posthog', () => ({ capture: jest.fn() }));
jest.mock('../../lib/services/notification-service', () => ({
  notificationService: {
    requestPermissionsAndRegisterToken: jest.fn(() => Promise.resolve(null)),
    fetchNotifications: jest.fn(() => Promise.resolve(mockRows)),
    syncBadgeCount: () => mockSync(),
    setupNotificationListeners: jest.fn(() => undefined),
  },
}));
jest.mock('../../lib/services/notification-realtime', () => ({
  isNotificationsChannelConnected: jest.fn(() => true),
  subscribeToNotifications: jest.fn((_userId: string, onChange: () => void) => {
    mockLive = onChange;
    return () => undefined;
  }),
}));
jest.mock('../../lib/navigation/deferred-deep-link', () => ({ openDeepLink: jest.fn() }));
jest.mock('../../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: jest.fn(() => Promise.resolve({ data: { session: { user: { id: 'me' } } } })),
      onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
    },
  },
}));

// eslint-disable-next-line import/first
import { NotificationProvider, useNotifications } from '../../lib/context/notification-context';

function Bell() {
  const { unreadCount } = useNotifications();
  return <Text testID="bell">{String(unreadCount)}</Text>;
}
const rows = (n: number, read = false) => Array.from({ length: n }, (_, i) => ({ id: `n${i}`, read }));

async function mount() {
  const ui = render(
    <NotificationProvider>
      <Bell />
    </NotificationProvider>
  );
  await waitFor(() => expect(mockLive).not.toBeNull());
  await act(async () => {});
  return { shown: () => String(ui.getByTestId('bell').props.children) };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSync.mockResolvedValue(0);
  mockLive = null;
  mockRows = [];
});

it('leaves archived rows out', async () => {
  mockRows = [{ id: 'a', read: false }, { id: 'b', read: false, archived: true }, { id: 'c', read: true }];
  const bell = await mount();
  expect(bell.shown()).toBe('1');
});

it('asks the server when there are more than the list loads', async () => {
  mockRows = rows(50);
  mockSync.mockResolvedValue(73);
  const bell = await mount();
  await waitFor(() => expect(bell.shown()).toBe('73'));
});

it('follows when a notice is cleared elsewhere, and puts the same number on the app icon', async () => {
  mockRows = rows(3);
  const bell = await mount();
  expect(bell.shown()).toBe('3');
  mockSync.mockClear();

  // Someone read the chat those were about: the rows come back read.
  mockRows = rows(3, true);
  mockSync.mockResolvedValue(0);
  await act(async () => mockLive?.());
  await waitFor(() => expect(bell.shown()).toBe('0'));
  expect(mockSync).toHaveBeenCalledTimes(1); // the app icon was set from the same read
});

describe('fallback poll', () => {
  const { isNotificationsChannelConnected } = jest.requireMock('../../lib/services/notification-realtime');

  async function pollOnce(connected: boolean) {
    await mount();
    (AppState as any).currentState = 'active';
    isNotificationsChannelConnected.mockReturnValue(connected);
    // The provider's only timer is the 30s poll; run its callback directly.
    const timers = intervals.filter(([, ms]) => ms === 30000);
    mockSync.mockClear();
    await act(async () => timers[timers.length - 1][0]());
    return mockSync.mock.calls.length;
  }

  let intervals: [() => void, number][] = [];
  let spy: jest.SpyInstance;
  beforeEach(() => {
    intervals = [];
    const real = global.setInterval;
    spy = jest.spyOn(global, 'setInterval').mockImplementation(((fn: () => void, ms: number) => {
      intervals.push([fn, ms]);
      return real(fn, ms);
    }) as any);
  });
  afterEach(() => {
    spy.mockRestore();
    isNotificationsChannelConnected.mockReturnValue(true);
  });

  it('asks the server only while realtime is down, as of the moment it is due', async () => {
    expect(await pollOnce(true)).toBe(0);
    expect(await pollOnce(false)).toBe(1);
  });

  it('keeps no faster timer running for the whole session', async () => {
    mockLive = null;
    await mount();
    expect(intervals.filter(([, ms]) => ms === 2000)).toHaveLength(0);
  });
});
