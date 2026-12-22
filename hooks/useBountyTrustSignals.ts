import { useEffect, useState } from 'react';
import {
  type BountyFundingState,
  getBountyFundingState,
} from '../lib/services/bounty-funding-service';
import {
  type ProfileActivityStats,
  profileStatsService,
} from '../lib/services/profile-stats-service';
import { deriveCoarseVerificationStatus } from '../lib/utils/normalize-profile';
import { formatAccountAge, formatPosterTrustSummary } from '../lib/utils/trust-summary';

export interface PosterIdentity {
  created_at?: string | null;
  stripe_identity_status?: string | null;
  id_verification_status?: string | null;
}

export interface BountyTrustSignalsData {
  /** Null until the backend answers, and when it doesn't. */
  fundingState: BountyFundingState | null;
  /** "Joined Mar 2026 · 3 completed bounties · ★4.7 (3)", or '' when nothing is known. */
  posterLine: string;
  idVerified: boolean;
}

/**
 * What a hunter can check about a bounty before offering: whether the money
 * is held, and the poster's account age, history and earned ID verification.
 * Read from the backend and left empty when it doesn't answer: nothing here
 * has a reassuring default. Shared by BountyTrustSignals (public page) and
 * the feed's detail sheet so both make the same claims.
 */
export function useBountyTrustSignals({
  bountyId,
  posterId,
  poster,
}: {
  bountyId: string | number;
  posterId?: string | null;
  poster?: PosterIdentity | null;
}): BountyTrustSignalsData {
  const [fundingState, setFundingState] = useState<BountyFundingState | null>(null);
  const [stats, setStats] = useState<ProfileActivityStats | null>(null);

  useEffect(() => {
    let active = true;
    setFundingState(null);
    getBountyFundingState(bountyId).then((state) => {
      if (active) setFundingState(state);
    });
    return () => {
      active = false;
    };
  }, [bountyId]);

  useEffect(() => {
    let active = true;
    setStats(null);
    if (!posterId) return;
    profileStatsService.getActivityStatsOrNull(String(posterId)).then((result) => {
      if (active) setStats(result);
    });
    return () => {
      active = false;
    };
  }, [posterId]);

  const history = stats
    ? formatPosterTrustSummary({
        bountiesCompleted: stats.bountiesCompleted,
        averageRating: stats.ratingAvg,
        ratingCount: stats.ratingCount,
      })
    : '';

  return {
    fundingState,
    posterLine: [formatAccountAge(poster?.created_at), history].filter(Boolean).join(' · '),
    idVerified:
      deriveCoarseVerificationStatus(
        poster?.stripe_identity_status ?? undefined,
        poster?.id_verification_status ?? undefined
      ) === 'verified',
  };
}
