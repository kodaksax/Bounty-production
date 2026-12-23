/**
 * #1214: "Mark all read" was a filled green pill with a shadow, the loudest
 * control on the Notifications screen. It is now a quiet text action in the
 * theme's green text colour, with the same touch height.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockMarkAll = jest.fn();
let mockUnread = 2;

jest.mock('expo-router', () => ({
  useRouter: () => ({ back: jest.fn(), push: jest.fn() }),
  // The screen marks everything read on focus; that is not what this tests.
  useFocusEffect: () => {},
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('lib/context/notification-context', () => ({
  useNotifications: () => ({
    notifications: [],
    unreadCount: mockUnread,
    loading: false,
    loadError: null,
    fetchNotifications: jest.fn(),
    markAllAsRead: mockMarkAll,
  }),
}));
jest.mock('providers/auth-provider', () => ({ useAuth: () => ({ session: { user: { id: 'me' } } }) }));
jest.mock('lib/posthog', () => ({ capture: jest.fn() }));
jest.mock('lib/services/notification-service', () => ({ notificationService: {} }));
jest.mock('lib/services/offline-queue-service', () => ({ offlineQueueService: { enqueue: jest.fn() } }));
jest.mock('../../components/ui/skeleton-loaders', () => ({ NotificationsListSkeleton: () => null }));
jest.mock('../../components/notifications/notification-action-sheet', () => ({ NotificationActionSheet: () => null }));
jest.mock('../../components/notifications/notification-list-item', () => ({ NotificationListItem: () => null }));

import { NotificationCenterScreen } from '../../components/notifications/notification-center-screen';

// The jest setup stubs StyleSheet.flatten, so merge the style arrays here.
const merge = (style: any): Record<string, any> =>
  Array.isArray(style) ? Object.assign({}, ...style.map(merge)) : style || {};

beforeEach(() => {
  jest.clearAllMocks();
  mockUnread = 2;
});

describe('Notifications › Mark all read is a quiet action (#1214)', () => {
  it('has no filled background, border or shadow', () => {
    render(<NotificationCenterScreen />);
    const button = screen.getByLabelText('Mark all 2 notifications as read');
    const style = merge(button.props.style);
    expect(style.backgroundColor).toBeUndefined();
    expect(style.borderWidth).toBeUndefined();
    expect(style.shadowOpacity ?? 0).toBe(0);
    expect(style.elevation ?? 0).toBe(0);
  });

  it('uses the green text colour and still marks everything read', () => {
    render(<NotificationCenterScreen />);
    expect(merge(screen.getByText('Mark all read').props.style).color).toBe(lightTheme.primaryLight);
    fireEvent.press(screen.getByLabelText('Mark all 2 notifications as read'));
    expect(mockMarkAll).toHaveBeenCalledTimes(1);
  });

  it('greys out when nothing is unread', () => {
    mockUnread = 0;
    render(<NotificationCenterScreen />);
    expect(merge(screen.getByText('Mark all read').props.style).color).toBe(lightTheme.textDisabled);
  });
});
