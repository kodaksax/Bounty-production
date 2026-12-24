// First posters who took their first bounty down within an hour, and what was
// done about it. Backed by admin_first_poster_recoveries() and
// admin_update_first_poster_recovery() from
// supabase/migrations/20261224120100_first_poster_recoveries.sql.
//
// Nothing here contacts anyone. A person gets in touch, then records it.
import { supabase } from '../supabase';

export const CONTACT_CHANNELS = ['email', 'phone', 'in_app', 'other'] as const;
export type ContactChannel = (typeof CONTACT_CHANNELS)[number];
export const CONTACT_CHANNEL_LABEL: Record<ContactChannel, string> = {
  email: 'Email',
  phone: 'Phone or text',
  in_app: 'In the app',
  other: 'Other',
};

export type RecoveryStatus = 'open' | 'contacted' | 'dismissed';

export interface FirstPosterRecovery {
  id: string;
  posterId: string;
  username: string | null;
  bountyId: string;
  title: string | null;
  deletedAt: string;
  minutesLive: number;
  huntersNotified: number | null;
  applications: number | null;
  /** Charged at posting, where a failed charge also deletes the bounty. */
  chargedAtPost: boolean;
  /** Found by the migration, so who deleted it isn't certain. */
  backfilled: boolean;
  status: RecoveryStatus;
  contactChannel: ContactChannel | null;
  contactedAt: string | null;
  note: string | null;
  repostedBountyId: string | null;
  repostedAt: string | null;
  returned: boolean;
  returnedAfterContact: boolean;
}

const count = (v: unknown): number | null => (typeof v === 'number' ? v : null);

export function toRecovery(row: Record<string, any>): FirstPosterRecovery {
  const live = (Date.parse(row.deleted_at) - Date.parse(row.posted_at)) / 60_000;
  return {
    id: row.id,
    posterId: row.poster_id,
    username: row.username ?? null,
    bountyId: row.bounty_id,
    title: row.title ?? null,
    deletedAt: row.deleted_at,
    minutesLive: Math.max(1, Math.round(live)),
    huntersNotified: count(row.context?.hunters_notified),
    applications: count(row.context?.applications),
    chargedAtPost: row.context?.funding_mode === 'at_post',
    backfilled: row.context?.backfilled === true,
    status: row.status,
    contactChannel: row.contact_channel ?? null,
    contactedAt: row.contacted_at ?? null,
    note: row.note ?? null,
    repostedBountyId: row.reposted_bounty_id ?? null,
    repostedAt: row.reposted_at ?? null,
    returned: row.returned === true,
    returnedAfterContact: row.returned_after_contact === true,
  };
}

/** What has happened since, in one line. */
export function sinceThenText(r: FirstPosterRecovery): string {
  if (r.repostedAt) {
    return r.contactedAt && Date.parse(r.repostedAt) > Date.parse(r.contactedAt)
      ? 'Posted again after you got in touch'
      : 'Posted again';
  }
  if (r.returnedAfterContact) return 'Back in the app since you got in touch, not posted again';
  if (r.returned) return 'Back in the app since, not posted again';
  return 'Not back since';
}

const NOT_APPLIED = new Set(['PGRST202', '42883']);

/** null when this server doesn't have the migration yet. Throws on any other failure. */
export async function fetchFirstPosterRecoveries(): Promise<FirstPosterRecovery[] | null> {
  const { data, error } = await supabase.rpc('admin_first_poster_recoveries');
  if (error) {
    if (NOT_APPLIED.has(error.code)) return null;
    throw new Error(error.message);
  }
  return ((data as Record<string, any>[] | null) ?? []).map(toRecovery);
}

export async function updateFirstPosterRecovery(
  id: string,
  status: RecoveryStatus,
  detail: { channel?: ContactChannel; note?: string } = {}
): Promise<void> {
  const { error } = await supabase.rpc('admin_update_first_poster_recovery', {
    p_id: id,
    p_status: status,
    p_channel: detail.channel ?? null,
    p_note: detail.note?.trim() || null,
  });
  if (error) throw new Error(error.message);
}
