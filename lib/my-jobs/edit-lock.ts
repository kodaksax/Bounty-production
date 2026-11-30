/**
 * What a poster can still change on a job they posted.
 *
 * Open and nobody hired (canPosterCancelBounty): the job can be edited. Once
 * someone has offered, the pay and the requirements stay as they are, because
 * people offered on them.
 * The words of the job (title, description, location) can still change, so a
 * poster can add a detail a helper asked about. The server freezes the money
 * fields too (fn_bounties_enforce_funding_before_work).
 *
 * Hired or ended: nothing changes.
 */
import { Alert } from 'react-native';
import { analyticsService } from '../services/analytics-service';
import type { Bounty } from '../services/database.types';

export type EditSurface = 'job_screen' | 'my_jobs' | 'postings_list';

export const LOCKED_TERMS_NOTE =
  'Someone has offered to do this job, so the pay and requirements stay as they are. You can still change the title, description, and location.';

export const TERMS_LOCKED_TITLE = "The pay can't change now";

export const TERMS_LOCKED_MID_SAVE =
  'Someone offered to do this job while you were saving, so your changes were not saved. You can still change the title, description, and location.';

const TERMS_LOCKED_MID_EDIT =
  'Someone offered to do this job while you were editing, so the pay and requirements stay as they are. You can still change the title, description, and location.';

/** True when the edit touches the pay or the requirements. */
export function changesLockedTerms(
  bounty: Pick<Bounty, 'amount' | 'is_for_honor'>,
  updates: Partial<Bounty>
): boolean {
  if (updates.requirements_payload !== undefined || updates.category !== undefined) return true;
  if (updates.is_for_honor !== undefined && !!updates.is_for_honor !== !!bounty.is_for_honor) return true;
  return updates.amount !== undefined && Number(updates.amount) !== Number(bounty.amount ?? 0);
}

/** The part of an edit that stays allowed once someone has offered. */
export function onlyDetails(updates: Partial<Bounty>): Partial<Bounty> {
  const { title, description, location } = updates;
  return { title, description, location };
}

/**
 * The edit to save, given whether offers are in now. Null, after telling the
 * poster, when it would change the pay or requirements under an offer.
 */
export function applyOfferLock(
  bounty: Pick<Bounty, 'id' | 'amount' | 'is_for_honor'>,
  updates: Partial<Bounty>,
  offersIn: boolean,
  surface: EditSurface
): Partial<Bounty> | null {
  if (!offersIn) return updates;
  if (changesLockedTerms(bounty, updates)) {
    trackJobEditBlocked(bounty.id, surface, 'offer_arrived_mid_edit');
    Alert.alert(TERMS_LOCKED_TITLE, TERMS_LOCKED_MID_EDIT);
    return null;
  }
  return onlyDetails(updates);
}

/**
 * A poster saved an edit. Field names only, never their text. `terms_locked`
 * says whether offers were in, which is the edit this lock change opened up.
 */
export function trackJobDetailsEdited(
  bounty: Pick<Bounty, 'id' | 'title' | 'description' | 'amount' | 'is_for_honor'>,
  updates: Partial<Bounty>,
  surface: EditSurface,
  termsLocked: boolean
): void {
  const fields: string[] = [];
  if (updates.title !== undefined && updates.title !== bounty.title) fields.push('title');
  if (updates.description !== undefined && updates.description !== bounty.description) fields.push('description');
  if (updates.location !== undefined) fields.push('location');
  if (changesLockedTerms(bounty, updates)) fields.push('terms');
  void analyticsService.trackEvent('bounty_details_edited', {
    bounty_id: String(bounty.id),
    role: 'poster',
    surface,
    terms_locked: termsLocked,
    fields_changed: fields,
  });
}

/** A poster tried to edit and was told why they can't. */
export function trackJobEditBlocked(
  bountyId: Bounty['id'],
  surface: EditSurface,
  reason: 'hired' | 'ended' | 'offer_arrived_mid_edit'
): void {
  void analyticsService.trackEvent('bounty_edit_blocked', {
    bounty_id: String(bountyId),
    role: 'poster',
    surface,
    reason,
  });
}
