/**
 * Opens the job someone came for, once they are in.
 *
 * Rendered by the tab shell, because every way in ends there: signing in, a
 * two-factor check, finishing sign-up days later. The job opens on top of the
 * shell, so Back goes to the feed.
 */
import { useRouter } from 'expo-router';
import { useEffect } from 'react';
import { analyticsService } from '../lib/services/analytics-service';
import { clearPendingJobLink, readPendingJobLink } from '../lib/storage/pending-job-link';

export function PendingJobLinkOpener() {
  const router = useRouter();
  useEffect(() => {
    let active = true;
    void readPendingJobLink().then((bountyId) => {
      if (!active || !bountyId) return;
      void clearPendingJobLink();
      analyticsService.trackEvent('shared_job_opened', { bounty_id: bountyId });
      router.push({ pathname: '/bounty/[id]', params: { id: bountyId, source: 'shared_link' } } as never);
    });
    return () => {
      active = false;
    };
  }, [router]);
  return null;
}
