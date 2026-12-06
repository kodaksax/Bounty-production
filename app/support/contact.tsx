/**
 * app/support/contact — start a conversation with the Bounty team.
 *
 * Every "Contact support" action lands here: a job's lifecycle action, the
 * hunter work and payout screens, dispute and cancel, Settings, and the
 * sign-in screen (signed out). Params:
 *   entry        where it was opened from (SupportEntryPoint), for the team
 *                and for analytics
 *   bountyId     the job it is about, if any; the server attaches the job's
 *   bountyTitle  title and status to the first message, and only for a job
 *                the person is part of
 *
 * It opens the support chat (PostHog Support, components/support/support-
 * thread). When the chat is unavailable it shows the older email form, so a
 * poster in a dispute always has a way to reach a person.
 */
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback } from 'react';
import { SupportFallback } from '../../components/support/support-fallback';
import { SupportThread } from '../../components/support/support-thread';
import { ROUTES } from '../../lib/routes';
import { toEntryPoint } from '../../lib/services/support-service';

function firstParam(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw && raw.trim().length > 0 ? raw : null;
}

export default function ContactSupportRoute() {
  const params = useLocalSearchParams<{ entry?: string; bountyId?: string; bountyTitle?: string }>();
  const router = useRouter();
  const bountyId = firstParam(params.bountyId);
  const bountyTitle = firstParam(params.bountyTitle);
  // Opened from a job before the entry param existed: still a job.
  const entry = toEntryPoint(firstParam(params.entry) ?? (bountyId ? 'job_poster' : 'help_center'));

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace(ROUTES.TABS.BOUNTY_APP as never);
  }, [router]);

  return (
    <SupportThread
      ticketId={null}
      entryPoint={entry}
      bountyId={bountyId}
      bountyTitle={bountyTitle}
      onBack={goBack}
      fallback={<SupportFallback onBack={goBack} bountyId={bountyId} bountyTitle={bountyTitle} />}
    />
  );
}
