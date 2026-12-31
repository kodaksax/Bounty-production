/**
 * lib/system-bars — the status-bar icon colour rule and the focus-scoped
 * override screens use when their top section isn't the theme background.
 */
import { NavigationContext } from 'expo-router/react-navigation';
import { act, render } from '@testing-library/react-native';
import React from 'react';
import { StatusBar } from 'react-native';
import {
  defaultStatusBarStyle,
  statusBarStyleFor,
  useStatusBarStyle,
  type BarStyle,
} from '../../../lib/system-bars';
import { darkTheme } from '../../../lib/themes/darkTheme';
import { lightTheme } from '../../../lib/themes/lightTheme';

type Listener = () => void;

function fakeNavigation(initiallyFocused = true) {
  let focused = initiallyFocused;
  const listeners: Record<'focus' | 'blur', Set<Listener>> = { focus: new Set(), blur: new Set() };
  return {
    isFocused: () => focused,
    addListener: (event: 'focus' | 'blur', cb: Listener) => {
      listeners[event].add(cb);
      return () => listeners[event].delete(cb);
    },
    emit(event: 'focus' | 'blur') {
      focused = event === 'focus';
      listeners[event].forEach(cb => cb());
    },
  };
}

function Probe({ style, active }: { style: BarStyle | null; active?: boolean }) {
  useStatusBarStyle(style, active);
  return null;
}

describe('statusBarStyleFor', () => {
  it('picks dark icons on the light theme background and light icons on the dark one', () => {
    expect(statusBarStyleFor(lightTheme.background)).toBe('dark');
    expect(statusBarStyleFor(darkTheme.background)).toBe('light');
  });

  it('picks light icons on the brand green', () => {
    expect(statusBarStyleFor(lightTheme.primary)).toBe('light');
  });

  it('accepts short and alpha hex, and falls back to light for anything else', () => {
    expect(statusBarStyleFor('#fff')).toBe('dark');
    expect(statusBarStyleFor('#000000ff')).toBe('light');
    expect(statusBarStyleFor('rgba(0,0,0,0.5)')).toBe('light');
    expect(statusBarStyleFor(undefined)).toBe('light');
  });

  it('agrees with the theme default for each theme', () => {
    expect(defaultStatusBarStyle(lightTheme.isDark)).toBe(statusBarStyleFor(lightTheme.background));
    expect(defaultStatusBarStyle(darkTheme.isDark)).toBe(statusBarStyleFor(darkTheme.background));
  });
});

describe('useStatusBarStyle', () => {
  let push: jest.SpyInstance;
  let pop: jest.SpyInstance;
  beforeEach(() => {
    push = jest.spyOn(StatusBar, 'pushStackEntry').mockImplementation(props => props as never);
    pop = jest.spyOn(StatusBar, 'popStackEntry').mockImplementation(() => {});
  });
  afterEach(() => {
    push.mockRestore();
    pop.mockRestore();
  });

  it('pushes the style while focused and pops it on unmount', () => {
    const view = render(<Probe style="light" />);
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0]).toMatchObject({ barStyle: 'light-content' });
    view.unmount();
    expect(pop).toHaveBeenCalledTimes(1);
    expect(pop.mock.calls[0][0]).toBe(push.mock.results[0].value);
  });

  it('pops on blur and pushes again on focus, so a screen opened on top never inherits it', () => {
    const nav = fakeNavigation(true);
    render(
      <NavigationContext.Provider value={nav as never}>
        <Probe style="light" />
      </NavigationContext.Provider>
    );
    expect(push).toHaveBeenCalledTimes(1);
    act(() => nav.emit('blur'));
    expect(pop).toHaveBeenCalledTimes(1);
    act(() => nav.emit('focus'));
    expect(push).toHaveBeenCalledTimes(2);
  });

  it('states nothing for null or an inactive pager page', () => {
    render(<Probe style={null} />);
    render(<Probe style="light" active={false} />);
    expect(push).not.toHaveBeenCalled();
  });

  it('replaces its entry when the style changes', () => {
    const view = render(<Probe style="light" />);
    view.rerender(<Probe style="dark" />);
    expect(pop).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(2);
    expect(push.mock.calls[1][0]).toMatchObject({ barStyle: 'dark-content' });
  });
});
