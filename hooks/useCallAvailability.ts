/**
 * Whether the signed-in person can call `otherUserId` about `bountyId` now
 * (rpc_call_availability). Reloads when the app comes back to the
 * foreground. Null ids = not asked (flag off, or the other person unknown).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { callService, type CallAvailability } from 'lib/services/call-service';

export interface CallAvailabilityState {
  availability: CallAvailability | null;
  loading: boolean;
  refresh: () => Promise<CallAvailability | null>;
}

export function useCallAvailability(bountyId: string | null, otherUserId: string | null): CallAvailabilityState {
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
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  return { availability, loading, refresh };
}
