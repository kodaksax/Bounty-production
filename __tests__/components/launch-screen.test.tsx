/**
 * The in-app launch screen (components/launch/launch-screen.tsx).
 *
 * What this pins down:
 * - it is an exact copy of the native splash (colour per phone scheme, the
 *   generated mark, the shared size) and only hides the native splash once
 *   its mark has loaded and painted;
 * - it holds until a launch-ready signal AND the fonts, then fades out and
 *   unmounts, and never comes back in the same JS runtime;
 * - a missing signal can only make it late: the cap always lets it go;
 * - the waiting ring appears only on a slow launch, and never under Reduce Motion.
 */

const mockHideNativeSplash = jest.fn();
jest.mock('../../lib/launch/native-splash', () => ({
  hideNativeSplash: () => mockHideNativeSplash(),
}));
let mockUpdating = false;
jest.mock('../../lib/launch/first-launch-update', () => ({
  useFirstLaunchUpdatePending: () => mockUpdating,
}));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));

let mockScheme: 'light' | 'dark' | null = 'light';
let mockReduceMotion = false;
const mockAnimations: { kind: string; config: Record<string, unknown> }[] = [];

jest.mock('react-native', () => {
  const React = require('react');
  class MockValue {
    value: number;
    constructor(v: number) {
      this.value = v;
    }
    setValue(v: number) {
      this.value = v;
    }
  }
  const finishing = (kind: string, config: Record<string, unknown>) => ({
    start: (cb?: (r: { finished: boolean }) => void) => {
      mockAnimations.push({ kind, config });
      cb?.({ finished: kind !== 'ring' });
    },
    stop: jest.fn(),
  });
  const host = (name: string) => (props: Record<string, unknown>) =>
    React.createElement(name, props, props.children as React.ReactNode);
  return {
    Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
    StyleSheet: {
      create: (s: unknown) => s,
      absoluteFillObject: { position: 'absolute' },
      flatten: (s: unknown) =>
        Object.assign({}, ...([] as unknown[]).concat(s).flat(Infinity).filter(Boolean)),
    },
    Appearance: { getColorScheme: () => mockScheme },
    AccessibilityInfo: {
      isReduceMotionEnabled: () => Promise.resolve(mockReduceMotion),
      addEventListener: () => ({ remove: () => {} }),
    },
    Image: host('Image'),
    View: host('View'),
    Text: host('Text'),
    Animated: {
      Value: MockValue,
      View: host('Animated.View'),
      timing: (_v: unknown, config: Record<string, unknown>) => ({ config }),
      parallel: (anims: { config: Record<string, unknown> }[]) => {
        // The ring runs to 2.4x; the exit runs opacity to 0 (and maybe the mark to 1.06).
        const isRing = anims.some(a => a.config.toValue === 2.4);
        return finishing(isRing ? 'ring' : 'exit', { count: anims.length, configs: anims.map(a => a.config) });
      },
    },
  };
});

import { act, render } from '@testing-library/react-native';
import React from 'react';
import {
  LAUNCH_MAX_HOLD_MS,
  LAUNCH_PREPARING_DELAY_MS,
  LaunchScreen,
  NATIVE_SPLASH_FALLBACK_MS,
} from '../../components/launch/launch-screen';
import { LAUNCH_MARK_SIZE, LAUNCH_PALETTE } from '../../lib/launch/launch-palette';
import { launchUpdateText } from '../../components/launch/launch-update-status';
import {
  hasLaunchScreenFinished,
  markLaunchReady,
  resetLaunchStateForTests,
} from '../../lib/launch/launch-state';

const FRAME_MS = 16;

beforeAll(() => {
  (global as any).requestAnimationFrame = (cb: () => void) => setTimeout(cb, FRAME_MS) as unknown as number;
  (global as any).cancelAnimationFrame = (h: number) => clearTimeout(h as unknown as NodeJS.Timeout);
});

beforeEach(() => {
  jest.useFakeTimers();
  resetLaunchStateForTests();
  mockHideNativeSplash.mockClear();
  mockAnimations.length = 0;
  mockScheme = 'light';
  mockReduceMotion = false;
  mockUpdating = false;
});

afterEach(() => {
  jest.useRealTimers();
});

function styleOf(node: { props: { style?: unknown } }): Record<string, unknown> {
  const flat = ([] as unknown[]).concat(node.props.style as unknown[]).flat(Infinity);
  return Object.assign({}, ...flat.filter(Boolean));
}

/**
 * Advance time one frame per act(), so React re-renders and runs effects
 * between steps — the launch sequence chains timers through state updates.
 */
async function flush(ms = 0) {
  let left = ms;
  do {
    const step = Math.min(FRAME_MS, left);
    await act(async () => {
      await Promise.resolve();
      jest.advanceTimersByTime(step);
      await Promise.resolve();
    });
    left -= step;
  } while (left > 0);
}

describe('launchUpdateText', () => {
  it.each([
    [{ isUpdatePending: false, isDownloading: false }, 'Checking for updates…'],
    [{ isUpdatePending: false, isDownloading: true }, 'Downloading the latest version…'],
    [
      { isUpdatePending: false, isDownloading: true, downloadProgress: 0.456 },
      'Downloading the latest version… 45%',
    ],
    [{ isUpdatePending: true, isDownloading: false }, 'Almost ready…'],
    // The second, queued fetch must not send the line back to downloading.
    [{ isUpdatePending: true, isDownloading: true, downloadProgress: 0.1 }, 'Almost ready…'],
  ])('%j reads "%s"', (state, text) => {
    expect(launchUpdateText(state)).toBe(text);
  });
});

describe('LaunchScreen', () => {
  it('is an exact copy of the native splash: scheme colour, shared mark size', async () => {
    const light = render(<LaunchScreen fontsReady />);
    expect(styleOf(light.getByTestId('launch-screen')).backgroundColor).toBe(
      LAUNCH_PALETTE.light.background
    );
    const mark = styleOf(light.getByTestId('launch-screen-mark'));
    expect(mark.width).toBe(LAUNCH_MARK_SIZE);
    expect(mark.height).toBe(LAUNCH_MARK_SIZE);
    // Android fades images in unless told not to; the copy must be instant.
    expect(light.getByTestId('launch-screen-mark').props.fadeDuration).toBe(0);
    light.unmount();

    resetLaunchStateForTests();
    mockScheme = 'dark';
    const dark = render(<LaunchScreen fontsReady />);
    expect(styleOf(dark.getByTestId('launch-screen')).backgroundColor).toBe(
      LAUNCH_PALETTE.dark.background
    );
    expect(styleOf(dark.getByTestId('launch-screen-ring')).borderColor).toBe(LAUNCH_PALETTE.dark.mark);
    dark.unmount();
  });

  it('hides the native splash only after its own mark has loaded and painted', async () => {
    const screen = render(<LaunchScreen fontsReady />);
    await flush(100);
    expect(mockHideNativeSplash).not.toHaveBeenCalled();

    await act(async () => {
      screen.getByTestId('launch-screen-mark').props.onLoad();
    });
    expect(mockHideNativeSplash).not.toHaveBeenCalled();
    await flush(FRAME_MS * 2);
    expect(mockHideNativeSplash).toHaveBeenCalledTimes(1);
  });

  it('still hides the native splash if the mark never reports loaded', async () => {
    render(<LaunchScreen fontsReady />);
    await flush(NATIVE_SPLASH_FALLBACK_MS + FRAME_MS * 2);
    expect(mockHideNativeSplash).toHaveBeenCalledTimes(1);
  });

  it('holds until the first screen is ready AND fonts are loaded, then fades and unmounts', async () => {
    const screen = render(<LaunchScreen fontsReady={false} />);
    await act(async () => {
      screen.getByTestId('launch-screen-mark').props.onLoad();
    });
    await flush(FRAME_MS * 2);

    await act(async () => {
      markLaunchReady('home');
    });
    await flush(FRAME_MS * 4);
    // Ready, but fonts are not: still covering.
    expect(screen.queryByTestId('launch-screen')).toBeTruthy();
    expect(mockAnimations.some(a => a.kind === 'exit')).toBe(false);

    screen.rerender(<LaunchScreen fontsReady />);
    await flush(FRAME_MS * 3);

    const exit = mockAnimations.find(a => a.kind === 'exit');
    expect(exit).toBeTruthy();
    // Fade plus a slight zoom on the mark.
    expect(exit!.config.count).toBe(2);
    expect(screen.queryByTestId('launch-screen')).toBeNull();
    expect(hasLaunchScreenFinished()).toBe(true);
  });

  it('never shows again in the same runtime (warm start / Android activity recreated)', async () => {
    const first = render(<LaunchScreen fontsReady />);
    await act(async () => {
      first.getByTestId('launch-screen-mark').props.onLoad();
      markLaunchReady('sign_in');
    });
    await flush(FRAME_MS * 6);
    expect(first.queryByTestId('launch-screen')).toBeNull();
    first.unmount();

    const second = render(<LaunchScreen fontsReady />);
    expect(second.queryByTestId('launch-screen')).toBeNull();
  });

  it('a missing signal only makes it late: the cap lets it go', async () => {
    const screen = render(<LaunchScreen fontsReady />);
    await act(async () => {
      screen.getByTestId('launch-screen-mark').props.onLoad();
    });
    await flush(LAUNCH_MAX_HOLD_MS - 100);
    expect(screen.queryByTestId('launch-screen')).toBeTruthy();
    await flush(100 + FRAME_MS * 3);
    expect(screen.queryByTestId('launch-screen')).toBeNull();
  });

  it('a new install fetching its update: says so, and the cap starts only afterwards', async () => {
    mockUpdating = true;
    const screen = render(<LaunchScreen fontsReady />);
    await act(async () => {
      screen.getByTestId('launch-screen-mark').props.onLoad();
    });
    expect(screen.queryByTestId('launch-screen-updating')).toBeNull();
    await flush(LAUNCH_MAX_HOLD_MS + 1000);
    expect(screen.queryByTestId('launch-screen')).toBeTruthy();
    expect(screen.queryByTestId('launch-screen-updating')).toBeTruthy();

    mockUpdating = false;
    screen.rerender(<LaunchScreen fontsReady />);
    expect(screen.queryByTestId('launch-screen-updating')).toBeNull();
    await flush(LAUNCH_MAX_HOLD_MS + FRAME_MS * 4);
    expect(screen.queryByTestId('launch-screen')).toBeNull();
  });

  it('shows the waiting ring only once the launch is slow', async () => {
    const screen = render(<LaunchScreen fontsReady />);
    await act(async () => {
      screen.getByTestId('launch-screen-mark').props.onLoad();
    });
    await flush(LAUNCH_PREPARING_DELAY_MS - 50);
    expect(mockAnimations.some(a => a.kind === 'ring')).toBe(false);
    await flush(60);
    expect(mockAnimations.some(a => a.kind === 'ring')).toBe(true);
  });

  it('a fast launch never shows the ring', async () => {
    const screen = render(<LaunchScreen fontsReady />);
    await act(async () => {
      screen.getByTestId('launch-screen-mark').props.onLoad();
      markLaunchReady('home');
    });
    await flush(LAUNCH_PREPARING_DELAY_MS + 200);
    expect(screen.queryByTestId('launch-screen')).toBeNull();
    expect(mockAnimations.some(a => a.kind === 'ring')).toBe(false);
  });

  it('under Reduce Motion: no ring, no zoom, a plain fade', async () => {
    mockReduceMotion = true;
    const screen = render(<LaunchScreen fontsReady />);
    await act(async () => {
      screen.getByTestId('launch-screen-mark').props.onLoad();
    });
    await flush(LAUNCH_PREPARING_DELAY_MS + 200);
    expect(mockAnimations.some(a => a.kind === 'ring')).toBe(false);

    await act(async () => {
      markLaunchReady('home');
    });
    await flush(FRAME_MS * 3);
    const exit = mockAnimations.find(a => a.kind === 'exit');
    expect(exit).toBeTruthy();
    expect(exit!.config.count).toBe(1);
    expect(screen.queryByTestId('launch-screen')).toBeNull();
  });

  it('stops intercepting touches and leaves the a11y tree as soon as it starts leaving', async () => {
    // Exit animation that does not finish synchronously, to observe the in-between state.
    const rn = require('react-native');
    const original = rn.Animated.parallel;
    rn.Animated.parallel = () => ({ start: () => {}, stop: () => {} });
    try {
      const screen = render(<LaunchScreen fontsReady />);
      // It hides itself from accessibility on the way out, so query hidden nodes too.
      const cover = () => screen.getByTestId('launch-screen', { includeHiddenElements: true });
      expect(cover().props.pointerEvents).toBe('auto');
      expect(cover().props.accessibilityViewIsModal).toBe(true);
      await act(async () => {
        screen.getByTestId('launch-screen-mark').props.onLoad();
        markLaunchReady('home');
      });
      await flush(FRAME_MS * 4);
      expect(cover().props.pointerEvents).toBe('none');
      expect(cover().props.accessibilityElementsHidden).toBe(true);
      expect(cover().props.importantForAccessibility).toBe('no-hide-descendants');
    } finally {
      rn.Animated.parallel = original;
    }
  });
});
