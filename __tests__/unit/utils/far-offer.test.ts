/**
 * Far-away offer heads-up (overnight audit, 2026-12-13). Pins the 50-mile
 * line (same as the server's is_far), that online jobs and unknown distances
 * never get it, the copy, and by source contract that job detail uses it in
 * the confirm dialog it already shows, without dropping the safety notice.
 */
import * as fs from 'fs';
import * as path from 'path';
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

describe('job detail confirm dialog', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '../../../components/bountydetailmodal.tsx'),
    'utf8'
  );

  it('asks with the far copy only when farOfferMiles says so, and keeps the safety notice', () => {
    const start = source.indexOf('const farMiles = farOfferMiles(bounty.work_type, bounty.distance)');
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, start + 700);
    expect(block).toContain('OFFER_COPY.farConfirmTitle');
    expect(block).toContain('OFFER_COPY.confirmTitle');
    expect(block).toContain('OFFER_COPY.farConfirmBody(farMiles)');
    // The safety notice still shows in both cases.
    expect(block.split('trustSafetyStrings.beforeAcceptance').length - 1).toBe(2);
    // The send button is unchanged: nothing is blocked.
    expect(block).toContain('handleApplyForBounty(true)');
  });
});
