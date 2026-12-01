/**
 * Calls between the viewer and one other person on one job, for the chat's
 * "Missed call from Maria · Call back" cards. Read from call_sessions (RLS:
 * only calls the viewer was part of). Nothing is written to messages.
 */
import { useCallback, useEffect, useState } from 'react';
import { supabase } from 'lib/supabase';
import { callService, type CallSessionRow } from 'lib/services/call-service';
import { uniqueRealtimeTopic } from 'lib/utils/realtime-topic';

export function useThreadCalls(bountyId: string | null, viewerId: string | null, otherId: string | null, enabled: boolean): CallSessionRow[] {
  const [calls, setCalls] = useState<CallSessionRow[]>([]);
  const active = enabled && !!bountyId && !!viewerId && !!otherId;

  const load = useCallback(async () => {
    if (!active) return;
    try {
      setCalls(await callService.listForPair(bountyId!, viewerId!, otherId!));
    } catch {
      /* cards are extra: keep what we had */
    }
  }, [active, bountyId, viewerId, otherId]);

  useEffect(() => {
    if (!active) {
      setCalls([]);
      return;
    }
    void load();
    let channel: ReturnType<typeof supabase.channel> | null = null;
    try {
      channel = supabase
        .channel(uniqueRealtimeTopic(`thread-calls:${bountyId}`))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'call_sessions', filter: `bounty_id=eq.${bountyId}` }, () => void load())
        .subscribe();
    } catch {
      channel = null;
    }
    return () => {
      try {
        if (channel) supabase.removeChannel(channel);
      } catch {
        /* best-effort */
      }
    };
  }, [active, bountyId, load]);

  return calls;
}
