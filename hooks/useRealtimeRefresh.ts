/**
 * Re-reads a screen's data when the rows behind it change on another device.
 *
 * The event is only a signal: `onChange` re-reads from the database, which
 * stays the source of truth, so a duplicate or out-of-order event is harmless.
 * Realtime never replays what was missed while the socket was down, so
 * `onChange` also runs when the channel rejoins after a drop and when the app
 * returns from the background. It runs once when the server starts listening,
 * too: a change between the screen's own first read and then is in neither.
 *
 * The home feed has its own channel (components/bounty-feed.tsx): it patches a
 * paginated list row by row instead of re-reading it.
 */
import { useEffect, useRef } from 'react';
import type { RealtimeTable } from '../lib/realtime/published-tables';
import { supabase } from '../lib/supabase';
import { uniqueRealtimeTopic } from '../lib/utils/realtime-topic';
import { useForegroundRefresh } from './useForegroundRefresh';

export interface RealtimeWatch {
  table: RealtimeTable;
  /** A Realtime filter, e.g. `id=eq.<uuid>`. */
  filter: string;
}

/** One action often writes several rows (accepting touches the bounty and every offer). */
export const REALTIME_REFRESH_COALESCE_MS = 200;

/** Join without the sign-in rather than never, if restoring it hangs. */
const AUTH_WAIT_MS = 5000;

/** The most values Realtime accepts in an `in` filter. */
const MAX_IN_VALUES = 100;

/** `column=in.(…)` for a list of ids, or null when there is nothing to watch. */
export function inFilter(column: string, ids: readonly string[]): string | null {
  return ids.length > 0 ? `${column}=in.(${ids.slice(0, MAX_IN_VALUES).join(',')})` : null;
}

export function useRealtimeRefresh({
  topic,
  watch,
  onChange,
  enabled = true,
}: {
  /** Names the channel; change it when the thing being watched changes. */
  topic: string;
  watch: readonly RealtimeWatch[];
  onChange: () => void;
  enabled?: boolean;
}) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const active = enabled && watch.length > 0;
  // By value, so a new array each render doesn't rebuild the channel.
  const watchKey = JSON.stringify(watch.map(w => [w.table, w.filter]));

  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let dropped = false;
    const refreshSoon = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        onChangeRef.current();
      }, REALTIME_REFRESH_COALESCE_MS);
    };

    let channel: ReturnType<typeof supabase.channel> | null = null;
    let left = false;
    const join = () => {
      if (left || channel) return;
      try {
        let building = supabase.channel(uniqueRealtimeTopic(topic));
        for (const [table, filter] of JSON.parse(watchKey) as [string, string][]) {
          building = building.on(
            'postgres_changes',
            { event: '*', schema: 'public', table, filter },
            refreshSoon
          );
        }
        building = building.on('system', {}, message => {
          if (message?.extension === 'postgres_changes' && message.status === 'ok') refreshSoon();
        });
        channel = building.subscribe(status => {
          if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            dropped = true;
          } else if (status === 'SUBSCRIBED' && dropped) {
            dropped = false;
            refreshSoon();
          }
        });
      } catch {
        channel = null; // realtime unavailable: focus and foreground re-reads still run
      }
    };

    // A screen opened from a link or a notification mounts before the saved
    // sign-in is restored. Joined then, the channel is a signed-out visitor's:
    // the server refuses it for good if it names a table they may not read.
    const signedIn = supabase.realtime?.setAuth?.();
    let authTimer: ReturnType<typeof setTimeout> | null = null;
    if (signedIn) {
      authTimer = setTimeout(join, AUTH_WAIT_MS);
      signedIn.then(join, join);
    } else {
      join();
    }

    return () => {
      left = true;
      if (authTimer) clearTimeout(authTimer);
      if (timer) clearTimeout(timer);
      // Best effort: it can reject as well as throw, and leaving a screen must
      // not surface either.
      try {
        if (channel) supabase.removeChannel(channel)?.catch?.(() => {});
      } catch {
        /* as above */
      }
    };
  }, [topic, watchKey, active]);

  useForegroundRefresh(() => {
    if (active) onChangeRef.current();
  });
}
