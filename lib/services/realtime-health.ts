/**
 * Shared handling of a realtime channel's subscribe status for the
 * reference-counted feeds (chat, inbox, notifications, follows).
 *
 * Realtime does not replay events missed while a channel was down (a network
 * drop, a server restart, the app in the background). supabase-js rejoins on
 * its own, so after a drop the next SUBSCRIBED is the moment to refetch; the
 * first SUBSCRIBED is skipped because the caller's initial load covers it.
 * Same approach as the bounty feed (components/bounty-feed.tsx).
 */
import { normalizeError } from '../utils/app-error';
import { reportError } from './monitoring';

export type RealtimeStatus = 'SUBSCRIBED' | 'TIMED_OUT' | 'CLOSED' | 'CHANNEL_ERROR' | string;

/**
 * Returns a `.subscribe()` callback that calls `onCatchUp` when the channel
 * comes back after an error, a timeout or a close, and reports errors and
 * timeouts (as warnings; reportError drops repeats within 30 s).
 */
export function realtimeStatusHandler(
  feed: string,
  onCatchUp: () => void
): (status: RealtimeStatus, err?: Error) => void {
  let dropped = false;
  return (status, err) => {
    if (status === 'SUBSCRIBED') {
      if (dropped) {
        dropped = false;
        try {
          onCatchUp();
        } catch {
          // a listener's refetch must not break the channel callback
        }
      }
      return;
    }
    if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      dropped = true;
    }
    if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      try {
        const appError = normalizeError(err ?? new Error(`Realtime ${status}`), {
          operation: `${feed}.subscribe`,
          workflow: 'realtime',
          category: 'network',
        });
        reportError(
          {
            ...appError,
            code: status === 'TIMED_OUT' ? 'realtime_timed_out' : 'realtime_channel_error',
            severity: 'warning',
          },
          { recovery: 'auto_retry' }
        );
      } catch {
        // monitoring must never break the app
      }
    }
  };
}
