/**
 * How many hunters were really told about a bounty the viewer just posted.
 *
 * The number is the server's own delivery ledger, read through
 * get_my_bounty_hunters_notified (20261224120000): a hunter counts once a push
 * provider accepted the push, the in-app notice was written, or the email was
 * accepted. Queued is not counted. Delivery takes a few seconds after posting,
 * so it is asked again a few times, then left alone.
 *
 * null means "don't say anything about it": not known yet, nobody was
 * notified, the read failed, or this server doesn't have the function. The
 * screen must read correctly without it.
 */
import { useEffect, useState } from 'react';
import { supabase } from 'lib/supabase';

const ASK_AFTER_MS = [0, 4_000, 10_000, 25_000];

export async function fetchHuntersNotified(bountyId: string): Promise<number | null> {
  try {
    const { data, error } = await supabase.rpc('get_my_bounty_hunters_notified', { p_bounty_id: bountyId });
    if (error || typeof data !== 'number' || !(data > 0)) return null;
    return data;
  } catch {
    return null;
  }
}

export function useHuntersNotified(bountyId: string | null | undefined, enabled = true): number | null {
  const [count, setCount] = useState<{ bountyId: string; n: number } | null>(null);

  useEffect(() => {
    if (!bountyId || !enabled) return;
    let stopped = false;
    const timers = ASK_AFTER_MS.map((ms) =>
      setTimeout(async () => {
        if (stopped) return;
        const n = await fetchHuntersNotified(bountyId);
        if (!stopped && n !== null) setCount({ bountyId, n });
      }, ms)
    );
    return () => {
      stopped = true;
      timers.forEach(clearTimeout);
    };
  }, [bountyId, enabled]);

  return count && count.bountyId === bountyId ? count.n : null;
}
