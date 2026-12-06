/**
 * Swipe actions on a notification row: mark read/unread (left) and archive
 * (right).
 *
 * The swipe icons used to animate through a hook called inside the
 * renderLeftActions / renderRightActions callbacks (react-hooks/rules-of-hooks
 * error). The hook then ran under whatever component invoked the callback, so
 * whether hook order stayed stable depended on Swipeable's internals. The icon
 * is now its own component (SwipeActionIcon). These tests pin the behaviour
 * that refactor must keep:
 *   - each action calls the right handler with the notification and closes the row;
 *   - the read action's label and icon follow the read state;
 *   - the icon scales 60% → 100% with swipe progress, clamped;
 *   - re-rendering across read-state changes keeps working (hook order).
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import type { Notification } from '../../lib/types';

const mockClose = jest.fn();
let mockProgress = { value: 1 };

jest.mock('react-native-gesture-handler/ReanimatedSwipeable', () => {
  const R = jest.requireActual('react') as typeof React;
  const RN = jest.requireMock('react-native');
  // Calls both render callbacks during its own render, as RNGH 2.30 does.
  const Swipeable = R.forwardRef(function Swipeable(props: any, ref: any) {
    R.useImperativeHandle(ref, () => ({ close: mockClose }));
    return R.createElement(
      RN.View,
      null,
      props.renderLeftActions?.(mockProgress),
      props.renderRightActions?.(mockProgress),
      props.children
    );
  });
  return { __esModule: true, default: Swipeable };
});

jest.mock('react-native-reanimated', () => {
  const RN = jest.requireMock('react-native');
  return {
    __esModule: true,
    default: { View: RN.View },
    View: RN.View,
    // Evaluates the worklet once, so the computed style lands on the View.
    useAnimatedStyle: (worklet: () => object) => worklet(),
  };
});

jest.mock('@expo/vector-icons', () => {
  const RN = jest.requireMock('react-native');
  const R = jest.requireActual('react') as typeof React;
  const MaterialIcons = ({ name }: { name: string }) => R.createElement(RN.Text, { testID: `icon-${name}` }, name);
  MaterialIcons.glyphMap = {};
  return { MaterialIcons };
});

jest.mock('hooks/useNormalizedProfile', () => ({
  useNormalizedProfile: () => ({ profile: null }),
}));

// Rendered only for a sender with a photo; these tests have none. The real
// module pulls in expo-image, which needs a native view manager.
jest.mock('components/ui/avatar', () => ({
  Avatar: () => null,
  AvatarImage: () => null,
  AvatarFallback: () => null,
}));

// eslint-disable-next-line import/first
import { NotificationListItem } from '../../components/notifications/notification-list-item';

function makeNotification(overrides: Partial<Notification> = {}): Notification {
  return {
    id: 'n-1',
    user_id: 'u-1',
    type: 'payment',
    title: 'Payment released',
    body: 'Your payout is on its way.',
    read: false,
    created_at: new Date().toISOString(),
    ...overrides,
  } as Notification;
}

function renderItem(notification: Notification) {
  const handlers = {
    onPress: jest.fn(),
    onLongPress: jest.fn(),
    onToggleRead: jest.fn(),
    onArchive: jest.fn(),
  };
  const utils = render(<NotificationListItem notification={notification} {...handlers} />);
  return { ...utils, handlers };
}

// Scale applied by the nearest ancestor of the icon that carries a transform
// (the Animated.View inside SwipeActionIcon).
function iconScale(name: string): number {
  let node: any = screen.getByTestId(`icon-${name}`).parent;
  while (node) {
    const style = node.props?.style;
    const flat = Array.isArray(style) ? Object.assign({}, ...style) : style;
    if (flat?.transform) return flat.transform[0].scale;
    node = node.parent;
  }
  throw new Error(`no animated ancestor with a transform for icon-${name}`);
}

beforeEach(() => {
  mockClose.mockClear();
  mockProgress = { value: 1 };
});

describe('NotificationListItem swipe actions', () => {
  it('marks an unread notification as read and closes the row', () => {
    const n = makeNotification({ read: false });
    const { handlers } = renderItem(n);

    fireEvent.press(screen.getByLabelText('Mark as read'));

    expect(handlers.onToggleRead).toHaveBeenCalledWith(n);
    expect(handlers.onArchive).not.toHaveBeenCalled();
    expect(mockClose).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('icon-mark-email-read')).toBeTruthy();
  });

  it('offers "Mark as unread" with the unread icon for a read notification', () => {
    const n = makeNotification({ read: true });
    const { handlers } = renderItem(n);

    fireEvent.press(screen.getByLabelText('Mark as unread'));

    expect(handlers.onToggleRead).toHaveBeenCalledWith(n);
    expect(screen.getByTestId('icon-mark-email-unread')).toBeTruthy();
  });

  it('archives the notification and closes the row', () => {
    const n = makeNotification();
    const { handlers } = renderItem(n);

    fireEvent.press(screen.getByLabelText('Archive'));

    expect(handlers.onArchive).toHaveBeenCalledWith(n);
    expect(handlers.onToggleRead).not.toHaveBeenCalled();
    expect(mockClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0, 0.6],
    [0.5, 0.8],
    [1, 1],
    [3, 1], // overshoot is clamped
    [-1, 0.6], // and so is a negative progress
  ])('scales the swipe icons with progress %p to %p', (progress, scale) => {
    mockProgress = { value: progress };
    renderItem(makeNotification());

    expect(iconScale('archive')).toBeCloseTo(scale);
    expect(iconScale('mark-email-read')).toBeCloseTo(scale);
  });

  it('keeps rendering when the read state flips between renders', () => {
    const { rerender, handlers } = renderItem(makeNotification({ read: false }));
    for (const read of [true, false, true]) {
      rerender(<NotificationListItem notification={makeNotification({ read })} {...handlers} />);
    }
    expect(screen.getByLabelText('Mark as unread')).toBeTruthy();
  });
});
