// hooks/useAdminOverview.ts — admin_overview() + admin_completion_funnel()
// for one UTC window.
//
// The two RPCs fail independently: a broken funnel must not blank the tiles,
// and inside admin_overview() each source already fails on its own. A refresh
// that fails while numbers are on screen keeps them and reports the error.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  adminOverviewClient,
  resolveWindow,
  type AdminFunnel,
  type AdminMetricClass,
  type AdminOverview,
  type OverviewWindowId,
} from '../lib/admin/adminOverviewClient';

interface UseAdminOverviewOptions {
  /** Skip the funnel RPC (the Command Center does not show it). */
  withFunnel?: boolean;
  cls?: AdminMetricClass;
}

interface UseAdminOverviewResult {
  overview: AdminOverview | null;
  funnel: AdminFunnel | null;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  funnelError: string | null;
  refetch: () => Promise<void>;
}

export function useAdminOverview(
  windowId: OverviewWindowId,
  { withFunnel = true, cls = 'external' }: UseAdminOverviewOptions = {}
): UseAdminOverviewResult {
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [funnel, setFunnel] = useState<AdminFunnel | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [funnelError, setFunnelError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(
    async (mode: 'initial' | 'refresh') => {
      const ticket = ++seq.current;
      if (mode === 'refresh') setIsRefreshing(true);
      else setIsLoading(true);

      const { from, to } = resolveWindow(windowId);
      const [o, f] = await Promise.allSettled([
        adminOverviewClient.fetchOverview({ from, to, cls }),
        withFunnel ? adminOverviewClient.fetchFunnel({ from, to, cls }) : Promise.resolve(null),
      ]);
      if (ticket !== seq.current) return;

      if (o.status === 'fulfilled') {
        setOverview(o.value);
        setError(null);
      } else {
        setError(messageOf(o.reason));
      }
      if (f.status === 'fulfilled') {
        setFunnel(f.value);
        setFunnelError(null);
      } else {
        setFunnelError(messageOf(f.reason));
      }
      setIsLoading(false);
      setIsRefreshing(false);
    },
    [windowId, withFunnel, cls]
  );

  useEffect(() => {
    void load('initial');
  }, [load]);

  const refetch = useCallback(() => load('refresh'), [load]);

  return { overview, funnel, isLoading, isRefreshing, error, funnelError, refetch };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? 'Unknown error');
}
