/**
 * Listings that were held or released by moderation (#1151).
 *
 * A moderation hold, or a suspended poster, hides a listing through RLS
 * (bounties_select_moderation_hold) without touching the bounties row, and
 * Realtime postgres_changes drops events a subscriber may not read. So a board
 * that already shows the listing could never learn it is gone.
 *
 * The database sends the ids on the public broadcast topic `bounty-visibility`
 * (supabase/migrations/20261223150000_bounty_visibility_broadcast.sql). The
 * message says only "look again": each listener reads the row back through
 * RLS, which settles whether it stays, goes or comes back. A forged message
 * therefore costs one read and changes nothing.
 *
 * One channel is shared by every listener and kept for the session.
 * supabase.channel(topic) returns the channel already registered under a
 * topic, so creating one per mount would add handlers to an already-joined
 * channel. Broadcast channels are cheap: no postgres_changes binding.
 */
import type { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from '../supabase';
import { logger } from '../utils/error-logger';

export const BOUNTY_VISIBILITY_TOPIC = 'bounty-visibility';
export const BOUNTY_VISIBILITY_EVENT = 'visibility_changed';

/** The database sends at most 100 ids; anything past this is ignored. */
const MAX_IDS = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Listener = (bountyId: string) => void;

const listeners = new Set<Listener>();
let channel: RealtimeChannel | null = null;

/** The ids in a `visibility_changed` payload; anything malformed is dropped. */
export function parseVisibilityPayload(payload: unknown): string[] {
  const ids = (payload as { ids?: unknown } | null | undefined)?.ids;
  if (!Array.isArray(ids)) return [];
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id === 'string' && UUID.test(id) && !out.includes(id)) out.push(id);
    if (out.length >= MAX_IDS) break;
  }
  return out;
}

function deliver(payload: unknown) {
  const ids = parseVisibilityPayload(payload);
  for (const id of ids) {
    for (const listener of Array.from(listeners)) {
      try {
        listener(id);
      } catch (error) {
        logger.warning('bounty_visibility.listener_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

/**
 * Call `listener` with each listing id whose visibility may have changed.
 * Returns the unsubscribe function.
 */
export function subscribeBountyVisibility(listener: Listener): () => void {
  listeners.add(listener);
  if (!channel) {
    try {
      channel = supabase
        .channel(BOUNTY_VISIBILITY_TOPIC)
        .on('broadcast', { event: BOUNTY_VISIBILITY_EVENT }, message => deliver(message?.payload))
        .subscribe();
    } catch (error) {
      channel = null;
      logger.warning('bounty_visibility.subscribe_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Tests only: forget the shared channel and every listener. */
export function __resetBountyVisibilityForTests() {
  listeners.clear();
  channel = null;
}
