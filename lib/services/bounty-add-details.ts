/**
 * "Add details" (#1049): the poster adds to a job's description after people
 * have applied, or after someone is hired.
 *
 * Full editing stays where it was (open, nobody applied, nobody hired): the
 * people who applied judged the job on its terms, and a hired helper agreed to
 * them. Adding is different. It never rewrites what was there, and never
 * touches the price, place, time or requirements. It only puts a dated line
 * under the description, so a poster can answer "how big is the stump?"
 * without the job changing under anyone.
 *
 * The server already allows this: the owner's UPDATE policy covers
 * `description` in every status, the structured requirements freeze
 * (requirements_frozen_after_application) and the escrow price lock never look
 * at it, and fn_bounties_enforce_posting_policy_on_update still refuses
 * contact details in the new text.
 */
import type { Bounty } from './database.types';
import { bountyService } from './bounty-service';
import { validateContactInfo } from '../utils/bounty-validation';

/** Longest single addition. */
export const MAX_ADDED_DETAILS_LENGTH = 500;
/** Longest the description may grow to through additions. */
export const MAX_DESCRIPTION_WITH_ADDITIONS = 4000;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The statuses where the job is still going and its details still matter. */
export function canAddBountyDetails(bounty: Pick<Bounty, 'status'> | null | undefined): boolean {
  return !!bounty && (bounty.status === 'open' || bounty.status === 'in_progress');
}

/** "Added Nov 30: …" under the existing description. Never changes the existing text. */
export function appendBountyDetails(current: string | null | undefined, addition: string, now: Date = new Date()): string {
  const added = `Added ${MONTHS[now.getMonth()]} ${now.getDate()}: ${addition.trim()}`;
  const before = (current ?? '').trimEnd();
  return before ? `${before}\n\n${added}` : added;
}

/** Why the text can't be added, in the poster's words, or null when it can. */
export function checkAddedDetails(current: string | null | undefined, addition: string): string | null {
  const text = addition.trim();
  if (!text) return 'Write what you want to add.';
  if (text.length > MAX_ADDED_DETAILS_LENGTH) return `Keep it under ${MAX_ADDED_DETAILS_LENGTH} characters.`;
  const contact = validateContactInfo(text);
  if (contact) return contact;
  if (appendBountyDetails(current, text).length > MAX_DESCRIPTION_WITH_ADDITIONS) {
    return 'This job already has a lot of added details. Message the people involved instead.';
  }
  return null;
}

export class AddDetailsRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AddDetailsRefusedError';
  }
}

/**
 * Appends `addition` to the live description and saves only `description`.
 * Re-reads the bounty first, so it appends to what is there now (not to a
 * stale copy on screen) and refuses a job that has ended since the page loaded.
 */
export async function addBountyDetails(bountyId: Bounty['id'], addition: string): Promise<Bounty> {
  const live = await bountyService.getById(bountyId);
  if (!live) throw new AddDetailsRefusedError('This job is no longer available.');
  if (!canAddBountyDetails(live)) {
    throw new AddDetailsRefusedError("This job has ended, so its details can't change now.");
  }
  const problem = checkAddedDetails(live.description, addition);
  if (problem) throw new AddDetailsRefusedError(problem);
  return bountyService.update(bountyId, { description: appendBountyDetails(live.description, addition) });
}
