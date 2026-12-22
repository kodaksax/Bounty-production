import type { BountyDraft } from 'app/hooks/useBountyDraft';
import { getBountyExactLocation } from '../../../lib/services/bounty-location-service';
import { bountyRequestService } from '../../../lib/services/bounty-request-service';
import { bountyService } from '../../../lib/services/bounty-service';

/**
 * The confirmation screen stays on the Post tab until the poster is done with
 * it, so the bounty can change underneath: edited or taken down on its own
 * page, applied to, hired. This reads where it stands now.
 */
export type PostedBountyRead =
  /** Couldn't be read. Keep showing what's there. */
  | { state: 'unknown' }
  /** Taken down, hired or finished: nothing left to do on the Post tab. */
  | { state: 'closed' }
  | { state: 'open'; hasApplicants: boolean; live: Partial<BountyDraft> };

/** A bounty posted offline has no row, and so no page, until it syncs. */
export function isQueuedBountyId(bountyId: string): boolean {
  return bountyId.startsWith('temp-');
}

export async function readPostedBounty(bountyId: string, shown: BountyDraft): Promise<PostedBountyRead> {
  if (isQueuedBountyId(bountyId)) return { state: 'unknown' };
  try {
    const [bounty, pending, exact] = await Promise.all([
      bountyService.getById(bountyId, { throwOnError: true }),
      bountyRequestService.getAll({ bountyId, status: 'pending', throwOnError: true }),
      getBountyExactLocation(bountyId),
    ]);
    if (!bounty || bounty.status !== 'open' || bounty.accepted_by) return { state: 'closed' };

    // The fields the bounty's own page can edit. updateBountyDetails sends the
    // whole draft, so a stale one here would put the old values back.
    const live: Partial<BountyDraft> = {
      title: bounty.title,
      description: bounty.description ?? '',
      amount: Number(bounty.amount) || 0,
      isForHonor: !!bounty.is_for_honor,
    };
    if (bounty.category) live.category = bounty.category;
    if (bounty.requirements_payload !== undefined) live.requirements = bounty.requirements_payload;
    // bounty.location is only the public "City, ST" label; the poster's
    // address comes from the exact-location read (null when it failed).
    if (shown.workType === 'in_person' && exact?.location && exact.location !== shown.location) {
      live.location = exact.location;
      live.latitude = exact.latitude ?? undefined;
      live.longitude = exact.longitude ?? undefined;
      live.unit = exact.unit ?? undefined;
      live.neighborhood = bounty.neighborhood ?? undefined;
      live.zipCode = bounty.zip_code ?? undefined;
    }
    return { state: 'open', hasApplicants: pending.length > 0, live };
  } catch {
    return { state: 'unknown' };
  }
}

/** `live` laid over an open detail screen's copy, minus what the poster changed there. */
export function rebaseDetailDraft(
  editing: BountyDraft,
  shown: BountyDraft,
  live: Partial<BountyDraft>
): BountyDraft {
  const untouched = Object.entries(live).filter(
    ([key]) => editing[key as keyof BountyDraft] === shown[key as keyof BountyDraft]
  );
  return { ...editing, ...Object.fromEntries(untouched) };
}
