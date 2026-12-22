/**
 * Whether the signed-in person can call `otherUserId` about `bountyId` now
 * (rpc_call_availability). Asks again when the app comes back to the
 * foreground, when `refreshKey` changes (lib/calls/call-refresh-key.ts: a hire
 * that happens while the screen is open must bring the Call button with it),
 * and a few times after a failed request, so a dropped connection doesn't hide
 * the button until the next visit.
 * Null ids = not asked (flag off, or the other person unknown).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { callService, type CallAvailability } from 'lib/services/call-service';

const RETRY_AFTER_MS = [3_000, 10_000, 30_000];

export interface CallAvailabilityState {
  availability: CallAvailability | null;
  loading: boolean;
  refresh: () => Promise<CallAvailability | null>;
}

export function useCallAvailability(
  bountyId: string | null,
  otherUserId: string | null,
  refreshKey: string = ''
): CallAvailabilityState {
  const [availability, setAvailability] = useState<CallAvailability | null>(null);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    if (!bountyId || !otherUserId) {
      setAvailability(null);
      return null;
    }
    const ticket = ++latest.current;
    setLoading(true);
    try {
      const next = await callService.getAvailability(bountyId, otherUserId);
      if (ticket === latest.current) setAvailability(next);
      return next;
    } catch {
      // Unknown is not "allowed": the button stays as it was; a tap re-asks the server.
      return null;
    } finally {
      if (ticket === latest.current) setLoading(false);
    }
  }, [bountyId, otherUserId]);

  useEffect(() => {
    if (!bountyId || !otherUserId) {
      void refresh(); // clears the last answer
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async (attempt: number) => {
      const answer = await refresh();
      if (answer || stopped || attempt >= RETRY_AFTER_MS.length) return;
      timer = setTimeout(() => void ask(attempt + 1), RETRY_AFTER_MS[attempt]);
    };
    void ask(0);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [refresh, refreshKey, bountyId, otherUserId]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  return { availability, loading, refresh };
}
