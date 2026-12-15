// hooks/useNeedsAttention.ts — admin_needs_attention() for one account class.
//
// Inside the RPC each source fails on its own and comes back as a source row;
// this hook only handles the whole call failing. A refresh that fails while
// rows are on screen keeps them and reports the error.
// Returning to a screen re-reads quietly, so a job settled or nudged from a row
// does not stay listed until someone pulls.
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AdminMetricClass } from '../lib/admin/adminOverviewClient';
import { needsAttentionClient, type NeedsAttention } from '../lib/admin/needsAttentionClient';

interface UseNeedsAttentionResult {
  data: NeedsAttention | null;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  refetch: () => Promise<void>;
}

export function useNeedsAttention(cls: AdminMetricClass = 'external'): UseNeedsAttentionResult {
  const [data, setData] = useState<NeedsAttention | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(
    async (mode: 'initial' | 'refresh' | 'silent') => {
      const ticket = ++seq.current;
      if (mode === 'refresh') setIsRefreshing(true);
      else if (mode === 'initial') setIsLoading(true);
      try {
        const next = await needsAttentionClient.fetch(cls);
        if (ticket !== seq.current) return;
        setData(next);
        setError(null);
      } catch (e) {
        if (ticket !== seq.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (ticket === seq.current) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [cls]
  );

  useEffect(() => {
    // A new class is a different inbox: don't show the old class's rows under it.
    setData(null);
    void load('initial');
  }, [load]);

  // The first focus is the mount, which the effect above already reads.
  const focused = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (focused.current) void load('silent');
      focused.current = true;
    }, [load])
  );

  const refetch = useCallback(() => load('refresh'), [load]);

  return { data, isLoading, isRefreshing, error, refetch };
}
