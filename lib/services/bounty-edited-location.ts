/**
 * Everything on a bounty that follows from its address, for when a poster
 * types a new one into the edit form.
 *
 * Saving `location` alone left the old neighborhood on every card ("Towson ·
 * Annapolis, MD") and cleared the map point without replacing it, which takes
 * the job out of every radius search. This resolves the address the way the
 * composer does. When it can't be placed, the stale parts are still cleared.
 */
import type { Bounty } from './database.types';
import { extractZipFromText } from '../utils/geo';
import { withTimeout } from '../utils/withTimeout';

/** A slow geocoder must not hold the save hostage. */
const GEOCODE_TIMEOUT_MS = 5000;

export async function describeEditedLocation(
  address: string,
  workType: Bounty['work_type']
): Promise<Partial<Bounty>> {
  const typed: Partial<Bounty> = { location: address };
  if (workType === 'online') return typed;
  const unplaced = {
    ...typed,
    neighborhood: null,
    zip_code: extractZipFromText(address) ?? null,
  };
  try {
    // Only when an address really changed: most edits never need the geocoder.
    const { locationService } = await import('./location-service');
    const coords = await withTimeout(locationService.geocodeAddress(address), GEOCODE_TIMEOUT_MS);
    if (!coords) return unplaced;
    const detail = await withTimeout(
      locationService.reverseGeocodeDetailed(coords),
      GEOCODE_TIMEOUT_MS
    ).catch(() => null);
    return {
      ...typed,
      latitude: coords.latitude,
      longitude: coords.longitude,
      neighborhood: detail?.neighborhood ?? null,
      zip_code: extractZipFromText(detail?.postalCode) ?? unplaced.zip_code,
    };
  } catch {
    return unplaced;
  }
}
