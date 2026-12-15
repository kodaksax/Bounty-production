import { act, render } from '@testing-library/react-native';
import * as React from 'react';

// Animations that the test finishes by hand, recording what was asked for.
const mockRuns: { kind: string; to: number; duration: number; native: boolean }[] = [];
let mockFinish: (() => void)[] = [];
jest.mock('react-native', () => {
  const ReactMock = require('react');
  const el = (name: string) => (props: any) => ReactMock.createElement(name, props, props.children);
  class Value {
    v: number;
    constructor(v: number) {
      this.v = v;
    }
    setValue(v: number) {
      this.v = v;
    }
    interpolate({ outputRange }: any) {
      return { of: this, outputRange };
    }
  }
  const timing = (value: Value, c: any) => ({
    start: (cb?: any) => {
      mockRuns.push({ kind: 'timing', to: c.toValue, duration: c.duration, native: c.useNativeDriver });
      mockFinish.push(() => {
        value.v = c.toValue;
        cb?.({ finished: true });
      });
    },
    stop: () => {},
  });
  return {
    StyleSheet: { create: (s: any) => s, flatten: (s: any) => s },
    View: el('View'),
    Text: el('Text'),
    Animated: {
      Value,
      View: el('AnimatedView'),
      Text: el('AnimatedText'),
      timing,
      parallel: (steps: any[]) => ({
        start: (cb?: any) => {
          let left = steps.length;
          steps.forEach(s => s.start(() => --left === 0 && cb?.({ finished: true })));
        },
        stop: () => {},
      }),
    },
  };
});

import { ChangeFade, LiveCard, LiveScope, LiveText, liveCue } from '../../components/ui/live-motion';

const Text = 'Text' as any;
const card = (props: any) => (
  <LiveCard reduceMotion={false} {...props}>
    <Text>card</Text>
  </LiveCard>
);
const outer = (r: any) => r.toJSON();
const styleOf = (r: any) => Object.assign({}, ...outer(r).props.style.filter(Boolean));
const finish = () =>
  act(() => {
    const done = mockFinish;
    mockFinish = [];
    done.forEach(f => f());
  });

beforeEach(() => {
  mockRuns.length = 0;
  mockFinish = [];
});

it('a new card fades in over 8px in 250-400 ms, on the native driver, with a fading accent', () => {
  const r = render(card({ cue: liveCue('new') }));
  expect(styleOf(r).opacity.v).toBe(0);
  expect(styleOf(r).transform[0].translateY.outputRange).toEqual([8, 0]);
  expect(mockRuns).toHaveLength(2);
  expect(mockRuns[0].duration).toBeGreaterThanOrEqual(250);
  expect(mockRuns[0].duration).toBeLessThanOrEqual(400);
  expect(mockRuns.every(x => x.native)).toBe(true);
  const accent = r.getByTestId('live-accent', { includeHiddenElements: true });
  expect(accent.props).toMatchObject({ pointerEvents: 'none', accessible: false });
  finish();
  expect(styleOf(r).opacity.v).toBe(1);
  expect(r.queryByTestId('live-accent', { includeHiddenElements: true })).toBeNull();
});

it('plays once: not on re-render, and not when the list remounts the card', () => {
  const cue = liveCue('new');
  const r = render(card({ cue }));
  const played = mockRuns.length;
  r.rerender(card({ cue }));
  r.unmount();
  const again = render(card({ cue }));
  expect(mockRuns).toHaveLength(played);
  expect(styleOf(again).opacity.v).toBe(1);
});

it('an update only tints: the card never leaves full opacity', () => {
  const r = render(card({}));
  expect(mockRuns).toHaveLength(0);
  r.rerender(card({ cue: liveCue('updated') }));
  expect(styleOf(r).opacity.v).toBe(1);
  expect(mockRuns).toHaveLength(1);
});

it('Reduce Motion keeps the fade and drops the movement', () => {
  const r = render(card({ cue: liveCue('new'), reduceMotion: true }));
  expect(styleOf(r).transform).toBeUndefined();
  expect(styleOf(r).opacity.v).toBe(0);
});

it('a first-load cue expires, so a row scrolled to later just appears', () => {
  const cue = { ...liveCue('settle'), at: Date.now() - 5000 };
  const r = render(card({ cue }));
  expect(styleOf(r).opacity.v).toBe(1);
  expect(mockRuns).toHaveLength(0);
});

it('ChangeFade runs when the value changes, not on mount or an equal re-render', () => {
  const view = (v: string) => (
    <ChangeFade value={v}>
      <Text>{v}</Text>
    </ChangeFade>
  );
  const r = render(view('a'));
  r.rerender(view('a'));
  expect(mockRuns).toHaveLength(0);
  r.rerender(view('b'));
  expect(mockRuns).toHaveLength(1);
});

describe('LiveText', () => {
  const Field = ({ words }: { words: string }) => <LiveText>{words}</LiveText>;
  const onCard = (words: string, cue?: any) => (
    <LiveCard reduceMotion={false} cue={cue}>
      <Field words={words} />
      <Field words="unrelated" />
    </LiveCard>
  );

  it('an edit fades the words that changed, and only those', () => {
    const r = render(onCard('$5'));
    r.rerender(onCard('$9', liveCue('updated')));
    expect(r.toJSON()).toBeTruthy();
    // One for the accent, one for the reward.
    expect(mockRuns).toHaveLength(2);
    expect(mockRuns.every(x => x.native && x.to <= 1)).toBe(true);
  });

  it("a poster's new name fades in without marking the card", () => {
    const r = render(onCard('dana'));
    r.rerender(onCard('dana.k', liveCue('fields')));
    expect(mockRuns).toHaveLength(1);
    expect(r.queryByTestId('live-accent', { includeHiddenElements: true })).toBeNull();
  });

  it('on a card, a change that is not a live edit just updates', () => {
    const r = render(onCard('2.1 mi'));
    r.rerender(onCard('2.0 mi')); // the viewer is walking
    r.rerender(onCard('1.9 mi', { ...liveCue('updated'), at: Date.now() - 10_000, played: true }));
    expect(mockRuns).toHaveLength(0);
  });

  it('off a card, and in a sheet opened from one, any change fades', () => {
    const r = render(<Field words="a" />);
    r.rerender(<Field words="b" />);
    expect(mockRuns).toHaveLength(1);
    const sheet = (words: string) => (
      <LiveCard reduceMotion={false}>
        <LiveScope>
          <Field words={words} />
        </LiveScope>
      </LiveCard>
    );
    const s = render(sheet('a'));
    s.rerender(sheet('b'));
    expect(mockRuns).toHaveLength(2);
  });

  it('reads words split by JSX as one value', () => {
    const price = (n: number) => <LiveText>${n}</LiveText>;
    const r = render(price(5));
    r.rerender(price(5));
    expect(mockRuns).toHaveLength(0);
    r.rerender(price(6));
    expect(mockRuns).toHaveLength(1);
  });
});
