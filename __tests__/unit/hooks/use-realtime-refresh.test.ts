import { act, renderHook } from '@testing-library/react-native';

const channels: any[] = [];
jest.mock('../../../lib/supabase', () => ({
  supabase: {
    channel: jest.fn((topic: string) => {
      const ch: any = { topic, handlers: [], configs: [], status: null };
      ch.on = jest.fn((type: string, config: any, handler: any) => {
        if (type === 'system') {
          ch.system = handler;
          return ch;
        }
        ch.configs.push(config);
        ch.handlers.push(handler);
        return ch;
      });
      ch.subscribe = jest.fn((cb: (s: string) => void) => {
        ch.status = cb;
        return ch;
      });
      channels.push(ch);
      return ch;
    }),
    removeChannel: jest.fn(() => Promise.resolve('ok')),
  },
}));
let foreground: () => void = () => {};
jest.mock('../../../hooks/useForegroundRefresh', () => ({
  useForegroundRefresh: (cb: () => void) => {
    foreground = cb;
  },
}));

import { inFilter, REALTIME_REFRESH_COALESCE_MS, useRealtimeRefresh } from '../../../hooks/useRealtimeRefresh';
import { supabase } from '../../../lib/supabase';

const watch = [
  { table: 'bounties' as const, filter: 'id=eq.1' },
  { table: 'bounty_requests' as const, filter: 'bounty_id=eq.1' },
];
const settle = () => act(() => void jest.advanceTimersByTime(REALTIME_REFRESH_COALESCE_MS));

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  channels.length = 0;
});
afterEach(() => jest.useRealTimers());

const mount = (onChange: () => void, over: object = {}) =>
  renderHook((p: any) => useRealtimeRefresh({ topic: 't', watch: [...watch], onChange, ...over, ...p }), {
    initialProps: {},
  });

it('re-reads once for a burst of events from one action', () => {
  const onChange = jest.fn();
  mount(onChange);
  expect(channels[0].configs.map((c: any) => c.table)).toEqual(['bounties', 'bounty_requests']);
  channels[0].handlers.forEach((h: any) => (h(), h()));
  settle();
  expect(onChange).toHaveBeenCalledTimes(1);
});

it('re-reads after a drop and rejoin, not on the first join', () => {
  const onChange = jest.fn();
  mount(onChange);
  channels[0].status('SUBSCRIBED');
  settle();
  expect(onChange).not.toHaveBeenCalled();
  channels[0].status('CHANNEL_ERROR');
  channels[0].status('SUBSCRIBED');
  settle();
  expect(onChange).toHaveBeenCalledTimes(1);
});

it('re-reads when the app returns from the background', () => {
  const onChange = jest.fn();
  mount(onChange);
  foreground();
  expect(onChange).toHaveBeenCalledTimes(1);
});

it('keeps one channel across re-renders and removes it on unmount', () => {
  const onChange = jest.fn();
  const { rerender, unmount } = mount(onChange);
  rerender({});
  expect(supabase.channel).toHaveBeenCalledTimes(1);
  channels[0].handlers[0]();
  unmount();
  settle();
  expect(onChange).not.toHaveBeenCalled(); // a pending re-read dies with the screen
  expect(supabase.removeChannel).toHaveBeenCalledWith(channels[0]);
});

it('opens nothing while disabled', () => {
  const onChange = jest.fn();
  mount(onChange, { enabled: false });
  foreground();
  expect(supabase.channel).not.toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalled();
});

it('inFilter caps at the 100 ids Realtime accepts', () => {
  expect(inFilter('id', [])).toBeNull();
  expect(inFilter('id', ['a', 'b'])).toBe('id=in.(a,b)');
  const many = Array.from({ length: 150 }, (_, i) => `x${i}`);
  expect(inFilter('id', many)!.split(',')).toHaveLength(100);
});

describe('a screen opened before the sign-in is restored', () => {
  const realtime = supabase as unknown as { realtime?: { setAuth: () => Promise<void> } };
  afterEach(() => {
    delete realtime.realtime;
  });
  const holdSignIn = () => {
    let restored!: () => void;
    realtime.realtime = { setAuth: () => new Promise<void>(resolve => (restored = resolve)) };
    return () => act(async () => restored());
  };

  it('joins once signed in, not before', async () => {
    const restore = holdSignIn();
    mount(jest.fn());
    expect(channels).toHaveLength(0);
    await restore();
    expect(channels).toHaveLength(1);
    act(() => void jest.advanceTimersByTime(10_000));
    expect(channels).toHaveLength(1);
  });

  it('joins anyway if that never finishes', () => {
    holdSignIn();
    mount(jest.fn());
    act(() => void jest.advanceTimersByTime(5000));
    expect(channels).toHaveLength(1);
  });

  it('never joins for a screen already left', async () => {
    const restore = holdSignIn();
    mount(jest.fn()).unmount();
    await restore();
    act(() => void jest.advanceTimersByTime(10_000));
    expect(channels).toHaveLength(0);
  });
});

it('looks once more when the server starts listening', () => {
  const onChange = jest.fn();
  mount(onChange);
  channels[0].system({ extension: 'postgres_changes', status: 'error' });
  channels[0].system({ extension: 'presence', status: 'ok' });
  settle();
  expect(onChange).not.toHaveBeenCalled();
  channels[0].system({ extension: 'postgres_changes', status: 'ok' });
  settle();
  expect(onChange).toHaveBeenCalledTimes(1);
});
