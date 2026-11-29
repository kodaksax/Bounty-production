/**
 * A message arriving in realtime keeps its message_type. Before, the live
 * mapping dropped it, so a server event card arriving live ("Accepted the
 * application." the moment a poster hires) had no type, counted as a
 * person's text, and was drawn as a bubble even in the job chat, which hides
 * server messages by type (lib/utils/hired-phase.ts isServerMessage).
 */
const mockHandlers: ((payload: any) => void)[] = [];

jest.mock('../../../lib/supabase', () => {
  const channel: any = {
    on: jest.fn((_event: string, _filter: unknown, handler: (payload: any) => void) => {
      mockHandlers.push(handler);
      return channel;
    }),
    subscribe: jest.fn(() => channel),
  };
  return { supabase: { channel: jest.fn(() => channel), removeChannel: jest.fn(() => Promise.resolve('ok')) } };
});

import { subscribeToMessages } from '../../../lib/services/supabase-messaging';
import { isServerMessage } from '../../../lib/utils/hired-phase';

it('keeps message_type on a live message', () => {
  const received: any[] = [];
  const stop = subscribeToMessages('conv-1', (m) => received.push(m));
  // The first handler is the INSERT listener.
  mockHandlers[0]({
    new: {
      id: 'm1', conversation_id: 'conv-1', sender_id: 'poster-1', text: 'Accepted the application.',
      created_at: '2026-11-25T10:00:00Z', message_type: 'system',
    },
  });
  stop();
  expect(received[0].messageType).toBe('system');
  expect(isServerMessage(received[0])).toBe(true);
});
