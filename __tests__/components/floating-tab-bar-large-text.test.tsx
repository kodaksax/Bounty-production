/**
 * The tab bar at normal and large text (feat/home-your-jobs-large-text,
 * restyled in the Dec 2026 nav redesign).
 *
 * The Whole-Job Test saw 12px labels that read "My…", "Wa…", "Ho…", "Pro…"
 * at 200%. Labels are never cut off: 13px at normal text (capped at 120%
 * scaling), and at large text (130%+ system text, or a screen under 330pt)
 * the bar shows four one-word tabs at 14px, Jobs · Home · Post · More, and
 * More opens Wallet and Profile. The unread badge stays 14px.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import * as RN from 'react-native';

jest.mock('lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('expo-blur', () => ({ BlurView: () => null }));
jest.mock('../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));

import { FloatingTabBar } from '../../components/ui/floating-tab-bar';

/** jest.setup.js mocks react-native's StyleSheet, so flatten by hand. */
function flat(style: unknown): Record<string, unknown> {
  const list = ([] as unknown[]).concat(style as never).flat(Infinity as 1);
  return list.reduce<Record<string, unknown>>((acc, s) => (s && typeof s === 'object' ? { ...acc, ...(s as object) } : acc), {});
}

const dims = RN.useWindowDimensions as jest.Mock;
let restore: (() => void) | null = null;
function windowOf(width: number, fontScale: number) {
  const original = dims.getMockImplementation();
  dims.mockImplementation(() => ({ width, height: 844, scale: 2, fontScale }));
  restore = () => dims.mockImplementation(original);
}
afterEach(() => {
  restore?.();
  restore = null;
});

const labels = () => screen.getAllByTestId(/^tab-label-/).map((n) => n.props.children as string);

function everyTextAtLeast(min: number) {
  for (const t of screen.UNSAFE_root.findAll((n) => (n.type as unknown) === 'Text')) {
    const size = flat(t.props.style).fontSize as number | undefined;
    if (size !== undefined) expect([t.props.children, size >= min]).toEqual([t.props.children, true]);
  }
}

describe('normal text', () => {
  beforeEach(() => windowOf(390, 1));

  it('keeps all five tabs, no label under 13px, none cut off', () => {
    render(<FloatingTabBar activeScreen="bounty" onNavigate={jest.fn()} unreadMessageCount={3} />);
    expect(labels()).toEqual(['My jobs', 'Wallet', 'Home', 'Post', 'Profile']);
    everyTextAtLeast(13);
    for (const label of screen.getAllByTestId(/^tab-label-/)) expect(label.props.numberOfLines).toBeUndefined();
  });
});

describe.each([
  ['200% system text', 390, 2],
  ['a browser zoomed to 200% (195pt wide)', 195, 1],
])('large text: %s', (_label, width, fontScale) => {
  beforeEach(() => windowOf(width, fontScale));

  it('shows four one-word tabs, no label under 14px, none cut off', () => {
    render(<FloatingTabBar activeScreen="bounty" onNavigate={jest.fn()} unreadMessageCount={3} />);
    expect(labels()).toEqual(['Jobs', 'Home', 'Post', 'More']);
    for (const l of labels()) expect(l).not.toMatch(/\s/);
    everyTextAtLeast(14);
    for (const label of screen.getAllByTestId(/^tab-label-/)) expect(label.props.numberOfLines).toBeUndefined();
  });

  it('More opens Wallet and Profile; picking one goes there', () => {
    const onNavigate = jest.fn();
    render(<FloatingTabBar activeScreen="bounty" onNavigate={onNavigate} />);
    expect(screen.queryByTestId('tab-more-sheet')).toBeNull();
    fireEvent.press(screen.getByTestId('tab-more'));
    // The sheet paints its own surface (AppModal's sheet has none), so the
    // rows don't float over the dimmed screen.
    expect(flat(screen.getByTestId('tab-more-sheet').props.style).backgroundColor).toBeTruthy();
    expect(screen.getByTestId('tab-more-wallet')).toBeTruthy();
    expect(screen.getByTestId('tab-more-profile')).toBeTruthy();
    fireEvent.press(screen.getByTestId('tab-more-wallet'));
    expect(onNavigate).toHaveBeenCalledWith('wallet');
    expect(screen.queryByTestId('tab-more-sheet')).toBeNull();
  });

  it('marks More as the current tab while on Wallet', () => {
    render(<FloatingTabBar activeScreen="wallet" onNavigate={jest.fn()} />);
    expect(screen.getByTestId('tab-more').props.accessibilityState).toEqual({ selected: true });
  });

  it('matches the large-text snapshot', () => {
    expect(render(<FloatingTabBar activeScreen="bounty" onNavigate={jest.fn()} />).toJSON()).toMatchSnapshot();
  });
});
