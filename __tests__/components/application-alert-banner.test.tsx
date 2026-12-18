import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Animated } from 'react-native';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 20, bottom: 0, left: 0, right: 0 }),
}));
let mockReduced = false;
jest.mock('../../hooks/use-accessible-animation', () => ({
  useAccessibleAnimation: () => ({ prefersReducedMotion: mockReduced }),
}));
jest.mock('../../lib/haptic-feedback', () => ({ hapticFeedback: { success: jest.fn() } }));
jest.mock('../../lib/posthog', () => ({ capture: jest.fn() }));
jest.mock('../../lib/navigation/navigation-guard', () => ({ runNavigationPress: (fn: () => void) => fn() }));
let mockLaunching = false;
jest.mock('../../lib/launch/launch-state', () => ({ useLaunchScreenVisible: () => mockLaunching }));
let mockAlert: any = null;
const mockDismiss = jest.fn();
jest.mock('../../lib/applications/application-alerts-context', () => ({
  useApplicationAlerts: () => ({ alert: mockAlert, dismissAlert: mockDismiss }),
}));

import { ALERT_VISIBLE_MS, ApplicationAlertBanner, LATE_TAP_MS } from '../../components/applications/application-alert-banner';
import { hapticFeedback } from '../../lib/haptic-feedback';

const person = (id: string, name: string) => ({ id, bountyId: 'couch', bountyTitle: 'Move a couch', name, avatar: null });
const one = { kind: 'applications', items: [person('r1', 'Jordan')] };

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockAlert = null;
  mockLaunching = false;
  mockReduced = false;
  // The global react-native mock never finishes an animation.
  (Animated as any).timing = jest.fn(() => ({
    start: (done?: (r: { finished: boolean }) => void) => done?.({ finished: true }),
    stop: jest.fn(),
  }));
  (AccessibilityInfo as any).announceForAccessibility = jest.fn();
});
afterEach(() => jest.useRealTimers());

it('shows nothing until someone applies', () => {
  expect(render(<ApplicationAlertBanner />).toJSON()).toBeNull();
});

it('says who and which bounty, aloud too, and opens that person', () => {
  mockAlert = one;
  render(<ApplicationAlertBanner />);
  expect(screen.getByText('New application')).toBeTruthy();
  expect(screen.getByText('Jordan is interested in your bounty.')).toBeTruthy();
  expect(screen.getByText('Move a couch')).toBeTruthy();
  expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledWith(
    'New application. Jordan is interested in your bounty. Move a couch.'
  );
  expect(hapticFeedback.success).toHaveBeenCalledTimes(1);
  fireEvent.press(screen.getByTestId('application-alert-open'));
  expect(mockPush).toHaveBeenCalledWith('/postings/couch?person=r1');
  expect(mockDismiss).toHaveBeenCalledTimes(1);
});

it('leaves by itself, and a second person restarts the clock', () => {
  mockAlert = one;
  const view = render(<ApplicationAlertBanner />);
  act(() => void jest.advanceTimersByTime(ALERT_VISIBLE_MS - 1000));
  mockAlert = { kind: 'applications', items: [person('r2', 'Sam'), ...one.items] };
  view.rerender(<ApplicationAlertBanner />);
  expect(screen.getByText('Sam and Jordan are interested in your bounty.')).toBeTruthy();
  act(() => void jest.advanceTimersByTime(ALERT_VISIBLE_MS - 1000));
  expect(mockDismiss).not.toHaveBeenCalled();
  act(() => void jest.advanceTimersByTime(1000));
  expect(mockDismiss).toHaveBeenCalledTimes(1);
  mockAlert = null;
  view.rerender(<ApplicationAlertBanner />);
  expect(screen.queryByText('2 new applications')).toBeNull();
});

// Shoal, 2026-12-15: the banner timed out as the agent tapped Review, and the
// tap opened the job card underneath it.
it('a tap just after it times out still opens that person, and nothing below', () => {
  mockAlert = one;
  const view = render(<ApplicationAlertBanner />);
  act(() => void jest.advanceTimersByTime(ALERT_VISIBLE_MS));
  expect(mockDismiss).toHaveBeenCalledTimes(1);
  mockAlert = null;
  view.rerender(<ApplicationAlertBanner />);
  act(() => void jest.advanceTimersByTime(LATE_TAP_MS - 100));
  fireEvent.press(screen.getByTestId('application-alert-open', { includeHiddenElements: true }));
  expect(mockPush).toHaveBeenCalledWith('/postings/couch?person=r1');
  expect(mockDismiss).toHaveBeenCalledTimes(1); // never the next alert's
  expect(screen.queryByTestId('application-alert', { includeHiddenElements: true })).toBeNull();
});

it('is gone for good after that, and at once when sent away', () => {
  mockAlert = one;
  const view = render(<ApplicationAlertBanner />);
  act(() => void jest.advanceTimersByTime(ALERT_VISIBLE_MS));
  mockAlert = null;
  view.rerender(<ApplicationAlertBanner />);
  act(() => void jest.advanceTimersByTime(LATE_TAP_MS));
  expect(screen.queryByTestId('application-alert', { includeHiddenElements: true })).toBeNull();

  mockAlert = { kind: 'applications', items: [person('r2', 'Sam')] };
  view.rerender(<ApplicationAlertBanner />);
  fireEvent.press(screen.getByLabelText('Dismiss'));
  mockAlert = null;
  view.rerender(<ApplicationAlertBanner />);
  expect(screen.queryByTestId('application-alert', { includeHiddenElements: true })).toBeNull();
});

it('does not leave from under a finger', () => {
  mockAlert = one;
  render(<ApplicationAlertBanner />);
  fireEvent(screen.getByTestId('application-alert-open'), 'pressIn');
  act(() => void jest.advanceTimersByTime(ALERT_VISIBLE_MS * 2));
  expect(mockDismiss).not.toHaveBeenCalled();
});

it('can be dismissed without opening anything', () => {
  mockAlert = one;
  render(<ApplicationAlertBanner />);
  fireEvent.press(screen.getByLabelText('Dismiss'));
  expect(mockDismiss).toHaveBeenCalledTimes(1);
  expect(mockPush).not.toHaveBeenCalled();
});

it('waits for the launch screen to leave', () => {
  mockAlert = one;
  mockLaunching = true;
  const view = render(<ApplicationAlertBanner />);
  expect(screen.queryByText('New application')).toBeNull();
  mockLaunching = false;
  view.rerender(<ApplicationAlertBanner />);
  expect(screen.getByText('New application')).toBeTruthy();
});
