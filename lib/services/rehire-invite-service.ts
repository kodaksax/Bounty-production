/**
 * "Tell <name>" on a repost of a finished job (#1317): lets a helper this
 * poster hired before know about the new job. The job stays public.
 *
 * invite_past_helper (20261223210000) decides who may be told: the caller's
 * own open job not held for review (20261229120000), a helper who finished a
 * job for them, neither side blocked, once per job and helper. A refusal is never the poster's problem, since the
 * job is already live, so this never throws.
 */
import { supabase } from '../supabase';
import { logger } from '../utils/error-logger';
import { analyticsService } from './analytics-service';

/** `sent` also covers a helper who had already been told about this job. */
export type RehireInviteResult = 'sent' | 'not_sent';

/** What the function raises when it won't send. Anything else is a failure. */
const REFUSALS = [
  'not_signed_in',
  'not_your_job',
  'job_not_open',
  'job_held_for_review',
  'not_a_past_helper',
  'helper_unavailable',
] as const;

function skipReason(message: string): string {
  return REFUSALS.find((reason) => message.includes(reason)) ?? 'error';
}

export async function invitePastHelper(bountyId: string, helperId: string): Promise<RehireInviteResult> {
  let message: string;
  try {
    const { data, error } = await supabase.rpc('invite_past_helper', {
      p_bounty_id: bountyId,
      p_helper_id: helperId,
    });
    if (!error && (data === 'sent' || data === 'already_sent')) {
      void analyticsService.trackEvent('rehire_invite_sent', {
        bounty_id: bountyId,
        already_sent: data === 'already_sent',
      });
      return 'sent';
    }
    message = error?.message ?? `unexpected result: ${String(data)}`;
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }

  const reason = skipReason(message);
  if (reason === 'error') logger.warning('invite_past_helper failed', { bountyId, message });
  trackRehireInviteSkipped(bountyId, reason);
  return 'not_sent';
}

/** The poster was offered "Tell <name>" and the helper was not told. */
export function trackRehireInviteSkipped(bountyId: string, reason: string): void {
  void analyticsService.trackEvent('rehire_invite_skipped', { bounty_id: bountyId, reason });
}
