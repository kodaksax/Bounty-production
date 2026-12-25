/**
 * The offline banner waits out a short blip before it shows.
 *
 * Coming back from the background, iOS reports the internet unreachable for a
 * moment. The banner used to show "You're offline. Some features
 * unavailable." and then "Back online" on every resume (PostHog Inbox
 * 01a273a8-4b8c-7ff3-8766-903db5eedb68). Now a drop shorter than the grace
 * period shows nothing; a real outage still shows, and recovery still says so.
 */
import { act, render, screen } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

let mockOnline = true;
const mockCheckConnection = jest.fn();

jest.mock('../../lib/themes/AppThemeContext', () => ({
  useAppThemeContext: () => ({ theme: lightTheme }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
jest.mock('../../hooks/useOfflineMode', () => ({
  useOfflineMode: () => ({
    isOnline: mockOnline,
    queuedItemsCount: 0,
    checkConnection: mockCheckConnection,
    isChecking: false,
  }),
}));

import { ConnectionStatus, OFFLINE_BANNER_GRACE_MS } from '../../components/connection-status';

const OFFLINE_TEXT = "You're offline. Some features unavailable.";

function setOnline(online: boolean, rerender: (el: React.ReactElement) => void) {
  mockOnline = online;
  rerender(<ConnectionStatus />);
}

describe('ConnectionStatus grace period', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockOnline = true;
  });
  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it('shows nothing while online', () => {
    render(<ConnectionStatus />);
    expect(screen.queryByText(OFFLINE_TEXT)).toBeNull();
    expect(screen.queryByText('Back online')).toBeNull();
  });

  it('a blip shorter than the grace period shows neither offline nor back online', () => {
    const { rerender } = render(<ConnectionStatus />);
    setOnline(false, rerender);
    act(() => {
      jest.advanceTimersByTime(OFFLINE_BANNER_GRACE_MS - 500);
    });
    expect(screen.queryByText(OFFLINE_TEXT)).toBeNull();

    setOnline(true, rerender);
    act(() => {
      jest.advanceTimersByTime(OFFLINE_BANNER_GRACE_MS * 2);
    });
    expect(screen.queryByText(OFFLINE_TEXT)).toBeNull();
    expect(screen.queryByText('Back online')).toBeNull();
  });

  it('a drop that lasts past the grace period shows the offline banner', () => {
    const { rerender } = render(<ConnectionStatus />);
    setOnline(false, rerender);
    expect(screen.queryByText(OFFLINE_TEXT)).toBeNull();
    act(() => {
      jest.advanceTimersByTime(OFFLINE_BANNER_GRACE_MS + 10);
    });
    expect(screen.getByText(OFFLINE_TEXT)).toBeTruthy();
    expect(screen.getByLabelText('Retry connection')).toBeTruthy();
  });

  it('after a real outage, coming back says Back online at once', () => {
    const { rerender } = render(<ConnectionStatus />);
    setOnline(false, rerender);
    act(() => {
      jest.advanceTimersByTime(OFFLINE_BANNER_GRACE_MS + 10);
    });
    expect(screen.getByText(OFFLINE_TEXT)).toBeTruthy();

    setOnline(true, rerender);
    expect(screen.getByText('Back online')).toBeTruthy();
    expect(screen.queryByText(OFFLINE_TEXT)).toBeNull();
  });
});
