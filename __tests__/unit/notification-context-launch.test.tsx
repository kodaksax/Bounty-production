/**
 * NotificationProvider at app launch.
 *
 *  - Mounting never shows the system push prompt: the provider sits at the app
 *    root, so on a fresh install it mounts on the signed-out landing page, and
 *    iOS only lets an app ask once. It may still register an existing grant.
 *  - The notification that launched the app is cleared once it is taken, so a
 *    reload cannot route to it a second time.
 */
import React from 'react';
import { render, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';

const mockRequest = jest.fn((_opts?: { prompt?: boolean }) => Promise.resolve(null));
const mockClearLast = jest.fn();
const mockGetLast = jest.fn(() => Promise.resolve(null as unknown));

jest.mock('expo-notifications', () => ({
  getLastNotificationResponseAsync: () => mockGetLast(),
  clearLastNotificationResponse: () => mockClearLast(),
}));

// A new router object on every render, so the launch effect re-runs while the
// first read of the launching notification is still in flight.
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));

jest.mock('../../lib/posthog', () => ({ capture: jest.fn() }));

jest.mock('../../lib/services/notification-service', () => ({
  notificationService: {
    requestPermissionsAndRegisterToken: (opts?: { prompt?: boolean }) => mockRequest(opts),
    fetchNotifications: jest.fn(() => Promise.resolve([])),
    getUnreadCount: jest.fn(() => Promise.resolve(0)),
    markAsRead: jest.fn(() => Promise.resolve()),
    markAllAsRead: jest.fn(() => Promise.resolve()),
    setupNotificationListeners: jest.fn(() => undefined),
  },
}));

jest.mock('../../lib/services/notification-realtime', () => ({
  isNotificationsChannelConnected: jest.fn(() => false),
  subscribeToNotifications: jest.fn(() => () => undefined),
}));

jest.mock('../../lib/navigation/deferred-deep-link', () => ({ openDeepLink: jest.fn() }));

jest.mock('../../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: jest.fn(() => Promise.resolve({ data: { session: null } })),
      onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
    },
  },
}));

// eslint-disable-next-line import/first
import { NotificationProvider } from '../../lib/context/notification-context';

function mount() {
  return render(
    <NotificationProvider>
      <Text>app</Text>
    </NotificationProvider>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetLast.mockImplementation(() => Promise.resolve(null));
});

describe('NotificationProvider at launch', () => {
  it('does not prompt for push permission when it mounts signed out', async () => {
    mount();
    await waitFor(() => expect(mockRequest).toHaveBeenCalled());
    for (const [opts] of mockRequest.mock.calls) {
      expect(opts).toEqual({ prompt: false });
    }
  });

  it('takes the launching notification once and clears it, even if the effect re-runs', async () => {
    mockGetLast.mockImplementation(() =>
      Promise.resolve({ notification: { request: { content: { data: { type: 'message' } } } } })
    );
    mount();
    await waitFor(() => expect(mockClearLast).toHaveBeenCalledTimes(1));
    // Past the router-ready delay: still one read, one clear.
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(mockGetLast).toHaveBeenCalledTimes(1);
    expect(mockClearLast).toHaveBeenCalledTimes(1);
  });

  it('clears nothing when the app was not opened from a notification', async () => {
    mount();
    await waitFor(() => expect(mockGetLast).toHaveBeenCalled());
    expect(mockClearLast).not.toHaveBeenCalled();
  });
});
