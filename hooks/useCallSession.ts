/**
 * One call's live state, straight from call_sessions (the server's record):
 * the app never decides a call is ringing or connected on its own. Realtime
 * pushes changes; while the call is live a 4-second re-read covers a dropped
 * realtime connection (e.g. while the person was in the phone's dialer).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { supabase } from 'lib/supabase';
import { isLiveCallStatus } from 'lib/calls/call-copy';
import { callService, type CallSessionRow } from 'lib/services/call-service';
import { uniqueRealtimeTopic } from 'lib/utils/realtime-topic';

const POLL_MS = 4000;

export function useCallSession(sessionId: string | null): { session: CallSessionRow | null; reload: () => Promise<void> } {
  const [session, setSession] = useState<CallSessionRow | null>(null);
  const current = useRef<string | null>(sessionId);
  current.current = sessionId;

  const reload = useCallback(async () => {
    if (!sessionId) return;
    try {
      const row = await callService.getSession(sessionId);
      if (current.current === sessionId && row) setSession(row);
    } catch {
      /* keep the last known state */
    }
  }, [sessionId]);

  useEffect(() => {
    setSession(null);
    if (!sessionId) return;
    void reload();
    let channel: ReturnType<typeof supabase.channel> | null = null;
    try {
      channel = supabase
        .channel(uniqueRealtimeTopic(`call-session:${sessionId}`))
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'call_sessions', filter: `id=eq.${sessionId}` }, (payload: any) => {
          if (current.current === sessionId && payload?.new) setSession((prev) => ({ ...(prev ?? {}), ...payload.new } as CallSessionRow));
        })
        .subscribe();
    } catch {
      channel = null;
    }
    const appState = AppState.addEventListener('change', (s) => {
      if (s === 'active') void reload();
    });
    return () => {
      appState.remove();
      try {
        if (channel) supabase.removeChannel(channel);
      } catch {
        /* best-effort */
      }
    };
  }, [sessionId, reload]);

  const live = isLiveCallStatus(session?.status ?? (sessionId ? 'dialing' : null));
  useEffect(() => {
    if (!sessionId || !live) return;
    const t = setInterval(() => void reload(), POLL_MS);
    return () => clearInterval(t);
  }, [sessionId, live, reload]);

  return { session, reload };
}
