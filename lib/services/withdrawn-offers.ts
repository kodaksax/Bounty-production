/**
 * The helper's own offers they took back in the last 30 days (#1171).
 * Withdrawing deletes the offer, so this reads the job history through
 * get_my_withdrawn_offers (20261230220000), which returns only the caller's.
 */
import { supabase } from '../supabase';

export interface WithdrawnOffer {
  bountyId: string;
  title: string;
  withdrawnAt: string;
}

/** Null when they couldn't be read (offline, or a database without the function). */
export async function fetchMyWithdrawnOffers(): Promise<WithdrawnOffer[] | null> {
  try {
    const { data, error } = await supabase.rpc('get_my_withdrawn_offers');
    if (error || !Array.isArray(data)) return null;
    return (data as { bounty_id: string; title: string | null; withdrawn_at: string }[]).map((row) => ({
      bountyId: String(row.bounty_id),
      title: row.title?.trim() || 'A job',
      withdrawnAt: row.withdrawn_at,
    }));
  } catch {
    return null;
  }
}
