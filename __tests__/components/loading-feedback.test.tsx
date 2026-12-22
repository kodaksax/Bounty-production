/**
 * The shared loading rules (hooks/useLoadingFeedback, components/ui/loading):
 * one spoken label per placeholder, words once a wait is long, and nothing
 * left running when the content arrives.
 */
import { act, render } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

jest.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

// eslint-disable-next-line import/first
import { BusyLabel, LoadingRegion, SLOW_LOADING_TEXT } from '../../components/ui/loading';
// eslint-disable-next-line import/first
import { ScreenLoader } from '../../components/ui/screen-loader';
// eslint-disable-next-line import/first
import { loadingThreshold } from '../../lib/motion';

describe('loading feedback', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('speaks one label and reports busy', () => {
    const { getByLabelText } = render(
      <LoadingRegion label="Loading bounties">
        <Text>block</Text>
      </LoadingRegion>
    );
    const region = getByLabelText('Loading bounties');
    expect(region.props.accessibilityRole).toBe('progressbar');
    expect(region.props.accessibilityState).toEqual({ busy: true });
  });

  it.each([
    ['a skeleton', <LoadingRegion key="r" label="Loading"><Text>block</Text></LoadingRegion>],
    ['the full-screen loader', <ScreenLoader key="s" label="Loading" />],
  ])('%s says so when the wait is long, and not before', (_name, element) => {
    const { queryByText } = render(element);
    act(() => {
      jest.advanceTimersByTime(loadingThreshold.slow - 1);
    });
    expect(queryByText(SLOW_LOADING_TEXT)).toBeNull();
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(queryByText(SLOW_LOADING_TEXT)).toBeTruthy();
  });

  it('leaves no timer behind when the content arrives first', () => {
    const { unmount } = render(
      <LoadingRegion>
        <Text>block</Text>
      </LoadingRegion>
    );
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a busy button says what it is doing', () => {
    const { getByText } = render(<BusyLabel label="Sending offer…" color="#fff" />);
    expect(getByText('Sending offer…')).toBeTruthy();
  });
});
