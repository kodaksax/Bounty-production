/**
 * "The story so far" for one job, from the server's event log
 * (public.get_job_story, migration 20261129120000_participant_job_story.sql).
 *
 * The read returns only what the caller may see: the poster and the chosen
 * helper get the job's story; a helper who wasn't chosen gets their own offer.
 * Rows carry no ids. This module only reads and checks the shape: it throws
 * when the read fails (including where the function isn't deployed yet), so
 * the caller can fall back to the job's own timestamps instead of showing a
 * story built from nothing.
 */
import { isSupabaseConfigured, supabase } from 'lib/supabase';

export const JOB_STORY_KINDS = [
  'posted',
  'offer',
  'offer_closed',
  'chosen',
  'card_held',
  'paid_in',
  'submitted',
  'sent_back',
  'approved',
  'paid',
  'reported',
  'reported_job',
  'cancelled',
  'refunded',
] as const;
export type JobStoryKind = (typeof JOB_STORY_KINDS)[number];
export type JobStoryActor = 'you' | 'poster' | 'helper' | null;
/** loading: not back yet · ready: the server's rows · failed: fall back to timestamps. */
export type JobStoryStatus = 'idle' | 'loading' | 'ready' | 'failed';

export interface JobStoryRow {
  kind: JobStoryKind;
  /** ISO time the server recorded. */
  at: string;
  actor: JobStoryActor;
  /** Only where the server returns one (money held, the helper's pay, a refund to the poster). */
  amount: number | null;
  /** Submit / send back round, from 0. */
  revision: number | null;
  /** The server reconstructed the time (a backfill), so the day may be off. */
  isEstimate: boolean;
}

const KIND_SET = new Set<string>(JOB_STORY_KINDS);
const ACTORS = new Set(['you', 'poster', 'helper']);

/** Unknown kinds (a newer server) are dropped, never guessed at. */
export function parseJobStoryRows(data: unknown): JobStoryRow[] {
  if (!Array.isArray(data)) throw new Error('job story: unexpected response');
  const rows: { seq: number; row: JobStoryRow }[] = [];
  for (const raw of data as any[]) {
    if (!raw || !KIND_SET.has(String(raw.kind))) continue;
    const at = raw.occurred_at ? new Date(String(raw.occurred_at)) : null;
    if (!at || Number.isNaN(at.getTime())) continue;
    const amount = raw.amount == null ? null : Number(raw.amount);
    rows.push({
      seq: Number(raw.seq) || 0,
      row: {
        kind: raw.kind as JobStoryKind,
        at: at.toISOString(),
        actor: ACTORS.has(String(raw.actor)) ? (raw.actor as JobStoryActor) : null,
        amount: amount != null && Number.isFinite(amount) ? amount : null,
        revision: raw.revision == null ? null : Number(raw.revision),
        isEstimate: raw.is_estimate === true,
      },
    });
  }
  // The server's order (it keeps "paid" after "approved"), not the clock's.
  return rows.sort((a, b) => a.seq - b.seq).map((r) => r.row);
}

export async function fetchJobStory(bountyId: string): Promise<JobStoryRow[]> {
  if (!isSupabaseConfigured) throw new Error('job story: not configured');
  const { data, error } = await supabase.rpc('get_job_story', { p_bounty_id: bountyId });
  if (error) throw new Error(`job story: ${error.code ?? ''} ${error.message ?? 'read failed'}`.trim());
  return parseJobStoryRows(data);
}
