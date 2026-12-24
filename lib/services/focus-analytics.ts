/**
 * Focus-first analytics: the four additive events the poster handoff asks
 * for (featured_job_viewed, job_switcher_opened, job_switched,
 * workspace_primary_tapped). snake_case properties, per
 * docs/analytics/EVENT_TAXONOMY_CUTOVER.md; analyticsService dual-sends the
 * camelCase keys. Every call is best-effort and never throws.
 */
import type { MyJob } from '../my-jobs/types';
import { analyticsService } from './analytics-service';

function fire(event: Parameters<typeof analyticsService.trackEvent>[0], props: Record<string, unknown>) {
  try {
    void Promise.resolve(analyticsService.trackEvent(event, props as never)).catch(() => {});
  } catch {
    // Measurement never breaks the screen it measures.
  }
}

function jobProps(job: MyJob) {
  return {
    bounty_id: job.bountyId,
    side: job.side,
    rank: job.rank,
    needs_you: job.needsYou,
    finished: job.finished,
  };
}

export function trackFeaturedJobViewed(job: MyJob, reason: 'auto' | 'manual'): void {
  fire('featured_job_viewed', { ...jobProps(job), reason });
}

export function trackJobSwitcherOpened(jobCount: number, offerCount: number): void {
  fire('job_switcher_opened', { job_count: jobCount, offer_count: offerCount });
}

export function trackJobSwitched(job: MyJob, fromBountyId: string | null): void {
  fire('job_switched', { ...jobProps(job), from_bounty_id: fromBountyId });
}

export function trackWorkspacePrimaryTapped(args: {
  bountyId: string;
  side: 'posted' | 'doing';
  screenId: string;
  action: string;
}): void {
  fire('workspace_primary_tapped', {
    bounty_id: args.bountyId,
    side: args.side,
    screen_id: args.screenId,
    action: args.action,
  });
}

/** "Your bounty is live." came on screen, once per bounty. */
export function trackPostedConfirmationViewed(args: { bountyId: string; funded: boolean; isComplete: boolean }): void {
  fire('posted_confirmation_viewed', {
    bounty_id: args.bountyId,
    funded: args.funded,
    is_complete: args.isComplete,
  });
}

export function trackPostedConfirmationTapped(args: {
  bountyId: string;
  action: 'manage' | 'see_applicants' | 'add_detail' | 'post_another';
  secondsSinceViewed: number | null;
}): void {
  fire('posted_confirmation_tapped', {
    bounty_id: args.bountyId,
    action: args.action,
    seconds_since_viewed: args.secondsSinceViewed,
  });
}

/** One bounty's page came on screen at this stage. `justPosted`: the composer opened it. */
export function trackJobWorkspaceViewed(args: {
  bountyId: string;
  side: 'posted' | 'doing';
  screenId: string;
  justPosted: boolean;
}): void {
  fire('job_workspace_viewed', {
    bounty_id: args.bountyId,
    side: args.side,
    screen_id: args.screenId,
    just_posted: args.justPosted,
  });
}

/** The messenger loaded with no conversations to show. */
export function trackMessagesEmptyStateViewed(): void {
  fire('messages_empty_state_viewed', {});
}

/** An admin recorded that they personally contacted a first poster. */
export function trackFounderOutreachCompleted(args: {
  recoveryId: string;
  channel: string;
  hoursSinceDeleted: number;
}): void {
  fire('founder_outreach_completed', {
    recovery_id: args.recoveryId,
    channel: args.channel,
    hours_since_deleted: args.hoursSinceDeleted,
  });
}
