import { useEffect, useRef, useState } from 'react';
import { getBountyExactLocation, type ExactBountyLocation } from '../lib/services/bounty-location-service';

/**
 * Exact address for a bounty, for its poster or accepted hunter only.
 *
 * `enabled` is the caller's own participant check — it saves a round trip for
 * people who'd be refused anyway. It is not the security boundary:
 * get_bounty_exact_location() re-checks auth.uid() server-side and returns
 * nothing to anyone else.
 *
 * `version` is the bounty's `updated_at`. The address lives in its own table
 * and an edit to it may show nowhere else on the row, so it is read again when
 * the bounty changes, with the old one on screen until the answer is in.
 */
export function useBountyExactLocation(
  bountyId: string | number | null | undefined,
  enabled: boolean,
  version?: string | null
) {
  const [exact, setExact] = useState<ExactBountyLocation | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const shownForRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || bountyId == null || bountyId === '') {
      shownForRef.current = null;
      setExact(null);
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    if (shownForRef.current !== String(bountyId)) {
      shownForRef.current = String(bountyId);
      setExact(null);
      setIsLoading(true);
    }
    getBountyExactLocation(String(bountyId)).then((result) => {
      if (cancelled) return;
      setExact(result);
      setIsLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [bountyId, enabled, version]);

  return { exact, isLoading };
}

/** "55 Elm Street, Boston, MA, Apt 4B" — the full exact line for participants. */
export function formatExactAddress(exact: ExactBountyLocation | null): string | null {
  if (!exact?.location) return null;
  return exact.unit ? `${exact.location}, ${exact.unit}` : exact.location;
}
