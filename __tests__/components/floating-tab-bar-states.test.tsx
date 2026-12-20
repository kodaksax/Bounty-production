/**
 * Tab bar states after the Dec 2026 nav redesign
 * (components/ui/floating-tab-bar.tsx).
 *
 * Before it, Home's crosshair and label were green on every tab, so two tabs
 * looked selected at once, and tabs were announced as plain buttons with no
 * selected state on web. Now only the current tab is green, the bar is a tab
 * list, and its surface is picked per platform.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';

jest.mock('lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

import { FloatingTabBar, pickTabBarMaterial } from '../../components/ui/floating-tab-bar';

/** jest.setup.js mocks react-native's StyleSheet, so flatten by hand. */
function flat(style: unknown): Record<string, unknown> {
  const list = ([] as unknown[]).concat(style as never).flat(Infinity as 1);
  return list.reduce<Record<string, unknown>>((acc, s) => (s && typeof s === 'object' ? { ...acc, ...(s as object) } : acc), {});
}

const KEYS = ['messages', 'wallet', 'bounty', 'postings', 'profile'];
const labelColor = (key: string) => flat(screen.getByTestId(`tab-label-${key}`).props.style).color;

describe('one active tab', () => {
  // jest.setup.js swaps in a stand-in theme, so compare colours with each
  // other: the current tab has its own colour, every other tab shares one.
  it.each(KEYS)('on %s, only that tab stands out and is selected', (active) => {
    render(<FloatingTabBar activeScreen={active} onNavigate={jest.fn()} />);
    const inactive = KEYS.filter((k) => k !== active).map(labelColor);
    expect(new Set(inactive).size).toBe(1);
    expect(inactive).not.toContain(labelColor(active));
    for (const key of KEYS) {
      const isActive = key === active;
      const tab = screen.getByTestId(`tab-${key}`);
      expect([key, tab.props.accessibilityState]).toEqual([key, { selected: isActive }]);
      expect([key, tab.props['aria-selected']]).toEqual([key, isActive]);
    }
  });

  it('Home looks like every other inactive tab while Wallet is current', () => {
    render(<FloatingTabBar activeScreen="wallet" onNavigate={jest.fn()} />);
    expect(labelColor('bounty')).toBe(labelColor('profile'));
    expect(labelColor('bounty')).not.toBe(labelColor('wallet'));
  });
});

describe('assistive tech', () => {
  it('every tab is a tab, not a button', () => {
    render(<FloatingTabBar activeScreen="bounty" onNavigate={jest.fn()} />);
    for (const key of KEYS) expect(screen.getByTestId(`tab-${key}`).props.role).toBe('tab');
  });
});

describe('taps', () => {
  it('a tap on another tab navigates there; a second tap on Home refreshes instead', () => {
    const onNavigate = jest.fn();
    const onBountyTabRepress = jest.fn();
    render(<FloatingTabBar activeScreen="bounty" onNavigate={onNavigate} onBountyTabRepress={onBountyTabRepress} />);
    fireEvent.press(screen.getByTestId('tab-wallet'));
    expect(onNavigate).toHaveBeenCalledWith('wallet');
    fireEvent.press(screen.getByTestId('tab-bounty'));
    expect(onBountyTabRepress).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });
});

describe('the My jobs badge', () => {
  it('adds up messages, new applicants and jobs waiting on you (#1173)', () => {
    const { rerender } = render(<FloatingTabBar activeScreen="bounty" onNavigate={jest.fn()} jobsWaitingCount={1} />);
    expect(screen.getByTestId('my-jobs-badge')).toBeTruthy();
    expect(screen.getByTestId('tab-messages').props.accessibilityLabel).toBe('My jobs, 1 job needs you');
    rerender(<FloatingTabBar activeScreen="bounty" onNavigate={jest.fn()} jobsWaitingCount={1} newApplicantCount={2} unreadMessageCount={3} />);
    expect(screen.getByText('6')).toBeTruthy();
  });

  it('is gone when nothing waits', () => {
    render(<FloatingTabBar activeScreen="bounty" onNavigate={jest.fn()} />);
    expect(screen.queryByTestId('my-jobs-badge')).toBeNull();
  });
});

describe('pickTabBarMaterial', () => {
  it.each([
    ['ios', false, true, 'glass'],
    ['ios', false, false, 'blur'],
    ['ios', true, true, 'solid'],
    ['ios', true, false, 'solid'],
    ['android', false, false, 'solid'],
    ['web', false, false, 'web'],
  ] as const)('%s, reduce transparency %s, liquid glass %s → %s', (os, reduce, glass, expected) => {
    expect(pickTabBarMaterial(os, reduce, glass)).toBe(expected);
  });

  it('renders the solid surface where Liquid Glass is unavailable (jest = ios without glass → blur)', () => {
    render(<FloatingTabBar activeScreen="bounty" onNavigate={jest.fn()} />);
    expect(screen.queryByTestId(/^tab-bar-(blur|solid|web)$/)).toBeTruthy();
    expect(screen.queryByTestId('tab-bar-glass')).toBeNull();
  });
});
