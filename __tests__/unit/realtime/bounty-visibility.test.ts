/**
 * lib/realtime/bounty-visibility.ts (#1151): one shared broadcast channel,
 * a strict payload parser, and listeners that can come and go.
 */
const handlers: { event: string; handler: (message: any) => void }[] = [];
const mockChannel: any = {
  on: jest.fn((_type: string, config: any, handler: any) => {
    handlers.push({ event: config?.event, handler });
    return mockChannel;
  }),
  subscribe: jest.fn(() => mockChannel),
};

jest.mock('../../../lib/supabase', () => ({
  supabase: { channel: jest.fn(() => mockChannel) },
}));
jest.mock('../../../lib/utils/error-logger', () => ({
  logger: { warning: jest.fn() },
}));

import { supabase } from '../../../lib/supabase';
import {
  BOUNTY_VISIBILITY_EVENT,
  BOUNTY_VISIBILITY_TOPIC,
  __resetBountyVisibilityForTests,
  parseVisibilityPayload,
  subscribeBountyVisibility,
} from '../../../lib/realtime/bounty-visibility';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const send = (payload: unknown) =>
  handlers.filter(h => h.event === BOUNTY_VISIBILITY_EVENT).forEach(h => h.handler({ payload }));

beforeEach(() => {
  jest.clearAllMocks();
  handlers.length = 0;
  __resetBountyVisibilityForTests();
});

describe('parseVisibilityPayload', () => {
  it('keeps uuids, once each, in order', () => {
    expect(parseVisibilityPayload({ ids: [A, B, A] })).toEqual([A, B]);
  });

  it('drops anything that is not a uuid', () => {
    expect(parseVisibilityPayload({ ids: ['1', 42, null, `${A}x`, A] })).toEqual([A]);
    expect(parseVisibilityPayload({ ids: 'nope' })).toEqual([]);
    expect(parseVisibilityPayload(null)).toEqual([]);
    expect(parseVisibilityPayload(undefined)).toEqual([]);
  });

  it('reads at most 100 ids', () => {
    const many = Array.from(
      { length: 150 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    expect(parseVisibilityPayload({ ids: many })).toHaveLength(100);
  });
});

describe('subscribeBountyVisibility', () => {
  it('shares one channel on the database topic between listeners', () => {
    subscribeBountyVisibility(jest.fn());
    subscribeBountyVisibility(jest.fn());
    expect(supabase.channel).toHaveBeenCalledTimes(1);
    expect(supabase.channel).toHaveBeenCalledWith(BOUNTY_VISIBILITY_TOPIC);
    // The migration sends to this topic and event; keep them in step.
    expect(BOUNTY_VISIBILITY_TOPIC).toBe('bounty-visibility');
    expect(BOUNTY_VISIBILITY_EVENT).toBe('visibility_changed');
  });

  it('calls every listener with every id, and stops after unsubscribe', () => {
    const first = jest.fn();
    const second = jest.fn();
    const stopFirst = subscribeBountyVisibility(first);
    subscribeBountyVisibility(second);

    send({ ids: [A, B] });
    expect(first.mock.calls).toEqual([[A], [B]]);
    expect(second.mock.calls).toEqual([[A], [B]]);

    stopFirst();
    send({ ids: [A] });
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(3);
  });

  it('a listener that throws does not stop the others', () => {
    const after = jest.fn();
    subscribeBountyVisibility(() => {
      throw new Error('boom');
    });
    subscribeBountyVisibility(after);
    send({ ids: [A] });
    expect(after).toHaveBeenCalledWith(A);
  });

  it('a channel that cannot be created is retried by the next listener', () => {
    (supabase.channel as jest.Mock).mockImplementationOnce(() => {
      throw new Error('no socket');
    });
    subscribeBountyVisibility(jest.fn());
    subscribeBountyVisibility(jest.fn());
    expect(supabase.channel).toHaveBeenCalledTimes(2);
  });
});
