/**
 * Jobs that can't move until this person does something: work to check, a
 * request to cancel to answer, or a change they were asked to make (#1173).
 *
 * My jobs works this out with everything else it shows, but it isn't loaded
 * while someone is on another tab, so its badge counted messages and new
 * applicants and stayed silent about these. Nothing is read beyond the jobs
 * that are under way, which for most people is none.
 *
 * The same answers as build-my-jobs: an open report pauses the job, so nothing
 * waits on either side.
 */
import { cancellationService } from '../services/cancellation-service';
import { completionService } from '../services/completion-service';
import { disputeService } from '../services/dispute-service';
import { supabase } from '../supabase';

interface JobUnderWay {
  id: string | number;
  status: string;
  poster_id?: string | null;
  user_id?: string | null;
  accepted_by?: string | null;
}

export function jobWaitsOn({
  job,
  userId,
  submissionStatus,
  cancellationFrom,
  reportOpen,
}: {
  job: JobUnderWay;
  userId: string;
  /** The latest work sent on the job. */
  submissionStatus?: string | null;
  /** Who asked to cancel, while that is unanswered. */
  cancellationFrom?: 'poster' | 'hunter' | null;
  reportOpen?: boolean;
}): boolean {
  if (reportOpen) return false;
  const posted = String(job.poster_id || job.user_id || '') === userId;
  if (job.status === 'cancellation_requested') {
    return cancellationFrom != null && cancellationFrom !== (posted ? 'poster' : 'hunter');
  }
  if (job.status !== 'in_progress') return false;
  return submissionStatus === (posted ? 'pending' : 'revision_requested');
}

/** How many. Throws when it couldn't be read, so a caller can keep the last answer. */
export async function countJobsWaitingOn(userId: string): Promise<number> {
  const { data, error } = await supabase
    .from('bounties')
    .select('id, status, poster_id, user_id, accepted_by')
    .in('status', ['in_progress', 'cancellation_requested'])
    .or(`poster_id.eq.${userId},accepted_by.eq.${userId}`);
  if (error) throw error;
  const jobs = (data ?? []) as JobUnderWay[];
  if (jobs.length === 0) return 0;

  const working = jobs.filter((job) => job.status === 'in_progress').map((job) => String(job.id));
  const cancelling = jobs.filter((job) => job.status === 'cancellation_requested').map((job) => job.id);
  const [submissions, cancellations, reports] = await Promise.all([
    completionService.getLatestSubmissionsForBounties(working, { throwOnError: true }),
    cancellationService.getPendingCancellationsForBounties(cancelling),
    disputeService.getOpenDisputeBountyIds(jobs.map((job) => job.id)),
  ]);
  return jobs.filter((job) =>
    jobWaitsOn({
      job,
      userId,
      submissionStatus: submissions.get(String(job.id))?.status,
      cancellationFrom: cancellations.get(String(job.id)),
      reportOpen: reports.has(String(job.id)),
    })
  ).length;
}
