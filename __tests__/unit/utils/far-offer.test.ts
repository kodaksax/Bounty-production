/**
 * Far-away offer heads-up (overnight audit, 2026-12-13). Pins the 50-mile
 * line (same as the server's is_far), that online jobs and unknown distances
 * never get it, and the copy. When job detail asks, and that a nearby offer
 * sends without asking, is in components/bounty-detail-sheet.test.tsx.
 */
import { FAR_OFFER_MILES, farOfferMiles } from '../../../lib/utils/far-offer';
import { OFFER_COPY } from '../../../lib/strings/offer-copy';
import { JARGON } from '../../helpers/jargon';

describe('farOfferMiles', () => {
  it('uses the same 50-mile line as the server is_far flag', () => {
    expect(FAR_OFFER_MILES).toBe(50);
    expect(farOfferMiles('in_person', 50)).toBeNull();
    expect(farOfferMiles('in_person', 50.4)).toBe(50);
    expect(farOfferMiles('in_person', 51)).toBe(51);
    expect(farOfferMiles('in_person', 807.6)).toBe(808);
  });

  it('never asks for online jobs', () => {
    expect(farOfferMiles('online', 2000)).toBeNull();
  });

  it('treats a missing work type as in person, like the rest of job detail', () => {
    expect(farOfferMiles(undefined, 120)).toBe(120);
    expect(farOfferMiles(null, 120)).toBe(120);
  });

  it('stays quiet when the distance is unknown or close', () => {
    expect(farOfferMiles('in_person', null)).toBeNull();
    expect(farOfferMiles('in_person', undefined)).toBeNull();
    expect(farOfferMiles('in_person', Number.NaN)).toBeNull();
    expect(farOfferMiles('in_person', 3)).toBeNull();
  });
});

describe('far offer copy', () => {
  it('says the distance and what the poster needs, in plain words', () => {
    expect(OFFER_COPY.farConfirmTitle).toBe('This job is in person');
    const body = OFFER_COPY.farConfirmBody(1240);
    expect(body).toContain('about 1,240 miles from you');
    expect(body).toContain('someone who can be there');
    expect(OFFER_COPY.farConfirmTitle).not.toMatch(JARGON);
    expect(body).not.toMatch(JARGON);
  });
});
