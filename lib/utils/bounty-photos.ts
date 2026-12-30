import type { Attachment } from '../types';
import type { Bounty } from '../services/database.types';

/**
 * A posted job's photos, for editing. Entries are returned exactly as stored,
 * so saving a list with one photo removed never rewrites the others.
 */
export function photosOfBounty(bounty: Pick<Bounty, 'attachments_json'>): Attachment[] {
  // A string from a read, already parsed from a live update (lib/utils/live-bounty.ts).
  let value: unknown = bounty.attachments_json;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? value.filter((entry) => entry && typeof entry === 'object') : [];
}

/** Both columns that hold photos: the detail sheet reads `attachments` first (bountyService.updateBountyDetails). */
export function photoUpdates(photos: Attachment[]): Partial<Bounty> {
  return { attachments_json: JSON.stringify(photos), attachments: photos } as unknown as Partial<Bounty>;
}
