/**
 * What a helper takes home, shown before they offer (feat/helper-take-home,
 * Whole-Job Test: Ray, Sid and Cam asked what they'd take home; the job and
 * offer screens showed the reward only).
 *
 *  1. The client estimate rounds exactly as the server's release does, for the
 *     brief's test values and for amounts released on staging.
 *  2. The copy on each surface: job detail / offer sheet rows, the
 *     how-you-get-paid sentence (only where the release really credits the
 *     Bounty wallet), the feed card line, and the button renames.
 *  3. "We'll tell you either way" stays out until othersToldOnHire.
 *  4. Jargon: every string this change shows.
 */
import { calculateHunterEarnings } from '../../../lib/constants/fees';
import { FOCUS_POLICY } from '../../../lib/constants/focus-policy';
import { OFFER_COPY } from '../../../lib/strings/offer-copy';
import { trustSafetyStrings } from '../../../lib/strings/trust-safety';
import { getApplicationSafetyMessage } from '../../../lib/utils/bounty-lifecycle';
import {
  describeOfferSheet,
  describeTakeHome,
  feedTakeHome,
  formatCents,
  hunterReceiptRows,
  offerToldEitherWay,
} from '../../../lib/utils/hunter-stage-copy';
import { splitPlatformFeeDollars, platformFeePercentFromEnv } from '../../../supabase/functions/_shared/platform-fee';
import { PLATFORM_FEE_PERCENT } from '../../../lib/constants/fees';
import { JARGON } from '../../helpers/jargon';

import { releasesToBountyWallet } from '../../../lib/utils/payment-architecture';

jest.mock('../../../lib/config', () => ({ config: { features: { paymentArchitectureVersion: '1' } } }));
const mockConfig: { features: { paymentArchitectureVersion: string } } = jest.requireMock('../../../lib/config').config;

/** The fee percent the v1/v2/v3 releases deduct: the secret, which must equal the app's 8. */
const SERVER_PCT = platformFeePercentFromEnv(String(PLATFORM_FEE_PERCENT));

describe('client take-home rounds like the server release', () => {
  it.each([
    // [gross, fee, take-home] — the brief's values at 8%, worked by hand.
    [30, 2.4, 27.6],
    [35, 2.8, 32.2],
    [33.33, 2.67, 30.66], // 266.64¢ fee rounds to 267¢
    [0.99, 0.08, 0.91], // 7.92¢ → 8¢
    [10_000, 800, 9_200],
    [123_456.78, 9_876.54, 113_580.24],
  ])('$%p → fee $%p, you get $%p, same as splitPlatformFeeDollars', (gross, fee, net) => {
    const client = calculateHunterEarnings(gross);
    const server = splitPlatformFeeDollars(gross, SERVER_PCT);
    expect(client.fee).toBe(fee);
    expect(client.net).toBe(net);
    expect(server.platformFee).toBe(fee);
    expect(server.hunterAmount).toBe(net);
  });

  it('the server split matches what staging actually credited (wallet_transactions type=release, 2026-11-14…25)', () => {
    // Read-only query on staging gwumwpoomwvkjyibdmpj, 2026-11-28: bounty
    // amount → credited amount. Every one is a 5% deduction, so staging's
    // PLATFORM_FEE_PERCENT secret is 5. Production deducts 8% (owner,
    // 2026-11-29) and the app shows 8%, so this checks the release's
    // rounding against real credits at staging's own rate.
    const STAGING_PCT = 5;
    const observed: [number, number][] = [
      [25, 23.75],
      [60, 57],
      [65, 61.75],
      [100, 95],
      [168, 159.6],
      [7, 6.65],
      [5, 4.75],
    ];
    for (const [gross, credited] of observed) {
      expect(splitPlatformFeeDollars(gross, STAGING_PCT).hunterAmount).toBe(credited);
    }
  });

  it('agrees with the server on every cent from $0.01 to $1,000', () => {
    let mismatches = 0;
    for (let c = 1; c <= 100_000; c++) {
      const gross = c / 100;
      const client = calculateHunterEarnings(gross);
      const server = splitPlatformFeeDollars(gross, SERVER_PCT);
      if (client.fee !== server.platformFee || client.net !== server.hunterAmount) mismatches++;
    }
    expect(mismatches).toBe(0);
  });
});

describe('job detail and offer sheet: Pays / Bounty\'s fee / You get', () => {
  it('$35 for Lee: the brief\'s rows and the wallet sentence', () => {
    const t = describeTakeHome({ amount: 35, posterName: 'Lee', releasesToWallet: true });
    expect(t?.rows).toEqual([
      { label: 'Pays', value: '$35.00' },
      { label: "Bounty's fee (8%)", value:'−\u2060$2.80' },
      { label: 'You get', value: '$32.20', strong: true },
    ]);
    expect(t?.howPaid).toBe(
      "When Lee says the job is done, $32.20 goes to your Bounty wallet. You can move it to your bank (1–3 business days) once you've added your bank."
    );
  });

  it.each([
    [30, '$30.00', '−\u2060$2.40', '$27.60'],
    [33.33, '$33.33', '−\u2060$2.67', '$30.66'],
    [0.99, '$0.99', '−\u2060$0.08', '$0.91'],
    [10_000, '$10,000.00', '−\u2060$800.00', '$9,200.00'],
  ])('$%p reads %s / %s / %s', (amount, pays, fee, net) => {
    const t = describeTakeHome({ amount, posterName: 'Lee', releasesToWallet: true });
    expect(t?.rows.map((r) => r.value)).toEqual([pays, fee, net]);
    expect(t?.howPaid).toContain(`, ${net} goes to your Bounty wallet.`);
  });

  it('leaves the sentence out where the release does not go to the Bounty wallet', () => {
    const t = describeTakeHome({ amount: 35, posterName: 'Lee', releasesToWallet: false });
    expect(t?.rows).toHaveLength(3);
    expect(t?.howPaid).toBeNull();
  });

  it('no poster name reads as a plain sentence', () => {
    expect(describeTakeHome({ amount: 35, posterName: null, releasesToWallet: true })?.howPaid).toMatch(/^When the poster says the job is done, \$32\.20/);
    expect(describeTakeHome({ amount: 35, posterName: '  ', releasesToWallet: true })?.howPaid).toMatch(/^When the poster says/);
  });

  it('honor jobs and jobs with no amount show no money', () => {
    expect(describeTakeHome({ amount: 35, isForHonor: true, posterName: 'Lee', releasesToWallet: true })).toBeNull();
    expect(describeTakeHome({ amount: 0, posterName: 'Lee', releasesToWallet: true })).toBeNull();
    expect(describeTakeHome({ amount: null, posterName: 'Lee', releasesToWallet: true })).toBeNull();
  });

  it('the offer sheet carries the same take-home as job detail', () => {
    const sheet = describeOfferSheet({ title: 'Mow', posterName: 'Lee', amount: 35, releasesToWallet: true });
    expect(sheet.takeHome).toEqual(describeTakeHome({ amount: 35, posterName: 'Lee', releasesToWallet: true }));
    // The old "You get … minus the service fee" item is gone: one place says it.
    expect(sheet.items.map((i) => i.title).join(' ')).not.toMatch(/You get|service fee/);
  });

  it('formatCents always shows cents', () => {
    expect(formatCents(28.5)).toBe('$28.50');
    expect(formatCents(30)).toBe('$30.00');
    expect(formatCents(NaN)).toBe('$0.00');
  });
});

describe('receipt (H.10) uses the same fee name as before hire', () => {
  it("\"Bounty's fee (8%)\", not \"Service fee\"", () => {
    const rows = hunterReceiptRows('Lee', 35);
    expect(rows.map((r) => r.label)).toEqual(['Lee paid', "Bounty's fee (8%)", 'You get']);
    expect(rows[1].label).toBe(describeTakeHome({ amount: 35, posterName: 'Lee', releasesToWallet: true })?.rows[1].label);
    for (const r of rows) expect(`${r.label} ${r.value}`).not.toMatch(JARGON);
  });
});

describe('the release path decides the sentence', () => {
  afterEach(() => {
    mockConfig.features.paymentArchitectureVersion = '1';
  });

  it('v1 jobs (the DB default, and every new job while the build flag is 1) credit the wallet', () => {
    expect(releasesToBountyWallet({ payment_architecture_version: 1 })).toBe(true);
    expect(releasesToBountyWallet({})).toBe(true);
    expect(releasesToBountyWallet(null)).toBe(true);
  });

  it('v2 and v3 jobs transfer to the helper\'s Stripe account, so no wallet sentence', () => {
    expect(releasesToBountyWallet({ payment_architecture_version: 2 })).toBe(false);
    expect(releasesToBountyWallet({ payment_architecture_version: 3 })).toBe(false);
  });

  it('a build that funds new jobs Stripe-native never promises the wallet', () => {
    mockConfig.features.paymentArchitectureVersion = '2';
    expect(releasesToBountyWallet({ payment_architecture_version: 1 })).toBe(false);
    mockConfig.features.paymentArchitectureVersion = '3';
    expect(releasesToBountyWallet({})).toBe(false);
  });
});

describe('feed card', () => {
  it('keeps the reward and adds "You get $27.60"', () => {
    expect(feedTakeHome(30)).toBe('You get $27.60');
    expect(feedTakeHome(35)).toBe('You get $32.20');
  });

  it('no line for honor or unpriced jobs', () => {
    expect(feedTakeHome(30, true)).toBeNull();
    expect(feedTakeHome(0)).toBeNull();
  });

  it('renames: "See job" and "Offer to do this job"', () => {
    expect(OFFER_COPY.seeJob).toBe('See job');
    expect(OFFER_COPY.offer).toBe('Offer to do this job');
  });
});

describe("We'll tell you either way", () => {
  const original = FOCUS_POLICY.othersToldOnHire;
  afterEach(() => {
    FOCUS_POLICY.othersToldOnHire = original;
  });

  it('is left out while othersToldOnHire is off (the people not chosen are not told yet)', () => {
    FOCUS_POLICY.othersToldOnHire = false;
    expect(offerToldEitherWay('Lee')).toBeNull();
    expect(describeOfferSheet({ title: 'Mow', posterName: 'Lee', amount: 35 }).toldEitherWay).toBeNull();
  });

  it('appears on the offer screens, paid or honor, once prompt 7 turns it on', () => {
    FOCUS_POLICY.othersToldOnHire = true;
    expect(offerToldEitherWay('Lee')).toBe("We'll tell you either way, as soon as Lee decides.");
    expect(offerToldEitherWay(null)).toBe("We'll tell you either way, as soon as the poster decides.");
    expect(describeOfferSheet({ title: 'Mow', posterName: 'Lee', amount: 0, isForHonor: true }).toldEitherWay).toBe(
      "We'll tell you either way, as soon as Lee decides."
    );
  });
});

describe('jargon', () => {
  it('every string this change shows is in plain words', () => {
    const original = FOCUS_POLICY.othersToldOnHire;
    FOCUS_POLICY.othersToldOnHire = true;
    const texts: string[] = [];
    for (const v of Object.values(OFFER_COPY)) texts.push(typeof v === 'function' ? (v as (x: never) => string)('Mow the lawn' as never) : v);
    for (const amount of [30, 35, 0.99]) {
      for (const releasesToWallet of [true, false]) {
        const t = describeTakeHome({ amount, posterName: 'Lee', releasesToWallet });
        t?.rows.forEach((r) => texts.push(r.label, r.value));
        if (t?.howPaid) texts.push(t.howPaid);
      }
      const sheet = describeOfferSheet({ title: 'Mow', posterName: 'Lee', amount, releasesToWallet: true });
      texts.push(sheet.title, sheet.label, sheet.field, sheet.send, sheet.cancel, sheet.toldEitherWay ?? '');
      sheet.items.forEach((i) => texts.push(i.title, i.detail));
    }
    texts.push(feedTakeHome(30) ?? '', offerToldEitherWay('Lee') ?? '');
    // The notices shown in the offer area of job detail and the offer sheet.
    texts.push(
      trustSafetyStrings.beforeAcceptance,
      trustSafetyStrings.applicationSent,
      trustSafetyStrings.pendingApplication,
      trustSafetyStrings.profile
    );
    const open = { id: 'b1', status: 'open', accepted_by: null, is_for_honor: false } as never;
    texts.push(
      getApplicationSafetyMessage({ bounty: open, viewerId: 'h1', requestStatus: 'pending', submitted: true }),
      getApplicationSafetyMessage({ bounty: open, viewerId: 'h1', requestStatus: 'pending' }),
      getApplicationSafetyMessage({ bounty: open, viewerId: 'h1', requestStatus: 'rejected' }),
      getApplicationSafetyMessage({ bounty: open, viewerId: 'h1', requestStatus: null }),
      getApplicationSafetyMessage({
        bounty: { id: 'b1', status: 'in_progress', accepted_by: 'h1', is_for_honor: true } as never,
        viewerId: 'h1',
        requestStatus: 'accepted',
      })
    );
    FOCUS_POLICY.othersToldOnHire = original;
    for (const text of texts) expect(text).not.toMatch(JARGON);
  });
});
