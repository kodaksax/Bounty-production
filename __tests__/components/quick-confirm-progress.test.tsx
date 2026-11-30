/**
 * QuickConfirm ("Choosing Ana…", screen 4b): the "Looks good (0:07)" button's
 * fill is ONE continuous linear animation over the whole countdown, on the
 * native thread — not a jump once a second (which looked laggy). It pauses
 * where it is when the countdown pauses and resumes for the remaining time.
 * The countdown text and the timeout confirm are unchanged.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Animated, AppState } from 'react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('expo-image', () => ({ Image: () => null }));

import { QuickConfirm } from '../../components/poster/quick-confirm';

const rows = [{ icon: 'work', title: 'Mount a TV', detail: 'Ana does it for $30' }];

let timingSpy: jest.SpyInstance;
let started: { config: any; stop: jest.Mock }[];

beforeEach(() => {
  jest.useFakeTimers();
  (AppState as any).currentState = 'active';
  (AppState as any).addEventListener = jest.fn(() => ({ remove: jest.fn() }));
  (AccessibilityInfo as any).addEventListener = jest.fn(() => ({ remove: jest.fn() }));
  (AccessibilityInfo as any).isScreenReaderEnabled = jest.fn(async () => false);
  started = [];
  timingSpy = jest.spyOn(Animated, 'timing').mockImplementation((_value: any, config: any) => {
    const stop = jest.fn();
    started.push({ config, stop });
    return { start: jest.fn(), stop, reset: jest.fn() } as any;
  });
});

afterEach(() => {
  timingSpy.mockRestore();
  jest.useRealTimers();
});

/** One second at a time: each tick re-renders before the next is scheduled. */
async function tick(seconds: number) {
  for (let i = 0; i < seconds; i++) {
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
  }
}

async function renderQuick(props: Partial<React.ComponentProps<typeof QuickConfirm>> = {}) {
  const onConfirm = jest.fn();
  const utils = render(
    <QuickConfirm
      name="Ana"
      rows={rows}
      note="Bounty holds your money."
      seconds={7}
      ready
      paddingTop={0}
      paddingBottom={0}
      onConfirm={onConfirm}
      onBack={jest.fn()}
      {...props}
    />
  );
  // Let the screen-reader check resolve so the countdown starts.
  await act(async () => {
    await Promise.resolve();
  });
  return { onConfirm, ...utils };
}

describe('QuickConfirm countdown fill', () => {
  it('runs one linear, native-driven animation over the full countdown', async () => {
    await renderQuick();
    expect(started).toHaveLength(1);
    const { config } = started[0];
    expect(config.toValue).toBe(1);
    expect(config.duration).toBe(7000);
    expect(config.useNativeDriver).toBe(true);
    // Linear: equal steps of time give equal steps of fill.
    expect(config.easing(0.25)).toBeCloseTo(0.25);
    expect(config.easing(0.5)).toBeCloseTo(0.5);
  });

  it('does not restart the animation each second while the number counts down', async () => {
    await renderQuick();
    expect(screen.getByText('Looks good (0:07)')).toBeTruthy();
    await tick(3);
    expect(screen.getByText('Looks good (0:04)')).toBeTruthy();
    expect(started).toHaveLength(1);
  });

  it('still confirms once, by timeout, when the countdown ends', async () => {
    const { onConfirm } = await renderQuick();
    await tick(6);
    expect(onConfirm).not.toHaveBeenCalled();
    await tick(2);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith('timeout');
  });

  it('stops while paused and starts again (for the remaining time) when it resumes', async () => {
    const { rerender, onConfirm } = await renderQuick();
    expect(started).toHaveLength(1);
    rerender(
      <QuickConfirm name="Ana" rows={rows} note="n" seconds={7} ready paused paddingTop={0} paddingBottom={0} onConfirm={onConfirm} onBack={jest.fn()} />
    );
    expect(started[0].stop).toHaveBeenCalled();
    rerender(
      <QuickConfirm name="Ana" rows={rows} note="n" seconds={7} ready paddingTop={0} paddingBottom={0} onConfirm={onConfirm} onBack={jest.fn()} />
    );
    expect(started).toHaveLength(2);
    expect(started[1].config.toValue).toBe(1);
    expect(started[1].config.duration).toBeLessThanOrEqual(7000);
  });

  it('runs no animation when a screen reader is on (no timer, just the button)', async () => {
    (AccessibilityInfo as any).isScreenReaderEnabled = jest.fn(async () => true);
    await renderQuick();
    expect(started).toHaveLength(0);
    expect(screen.getByText('Looks good')).toBeTruthy();
  });

  it.each([null, 0, -3, NaN])('runs no fill animation when there is no countdown (seconds=%p, the app default)', async (seconds) => {
    const { onConfirm } = await renderQuick({ seconds: seconds as any });
    await tick(10);
    expect(started).toHaveLength(0);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('tapping confirms now', async () => {
    const { onConfirm } = await renderQuick();
    fireEvent.press(screen.getByTestId('quick-confirm-yes'));
    expect(onConfirm).toHaveBeenCalledWith('tap');
  });
});
