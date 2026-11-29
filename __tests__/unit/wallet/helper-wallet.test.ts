/**
 * The Wallet's helper words and amounts (feat/helper-wallet).
 *
 * Regression: a helper with $70 held across two jobs saw "Balance $0.00",
 * "Add money" first, and history rows reading "Payment for bounty b2f8c0e0-…".
 */
import {
  describeHistoryRow,
  describeOnTheWay,
  describePayoutSetup,
  heldJobStage,
  PAYOUT_SETUP_NEEDS,
  READY_TO_MOVE,
  shouldShowPayoutSetup,
  titleFromDescription,
  walletSections,
} from '../../../lib/wallet/helper-wallet';
import { calculateHunterEarnings } from '../../../lib/constants/fees';
import { describeTakeHome } from '../../../lib/utils/hunter-stage-copy';
import type { WalletTransactionRecord } from '../../../lib/wallet-context';
import { JARGON } from '../../helpers/jargon';

const NOW = new Date('2026-11-29T18:00:00Z');

const dryCleaning = { id: 'b1', title: 'Pick up my dry cleaning', amount: 25, posterName: 'Lee Wright' };
const tap = { id: 'b2', title: 'Fix a dripping kitchen tap', amount: 45, posterName: 'Lee Wright' };

describe('On the way to you', () => {
  it('is $66.50 for $25 + $45 held, after the 5% fee, with each job named', () => {
    const w = describeOnTheWay([
      { ...dryCleaning, submissionStatus: 'pending' },
      { ...tap, submissionStatus: 'pending' },
    ])!;
    expect(w.label).toBe('On the way to you');
    expect(w.amount).toBe('$66.50');
    expect(w.countLine).toBe('2 jobs waiting for approval');
    expect(w.jobs.map((j) => [j.title, j.net, j.detail])).toEqual([
      ['Pick up my dry cleaning', '$23.75', 'Waiting for Lee to approve'],
      ['Fix a dripping kitchen tap', '$42.75', 'Waiting for Lee to approve'],
    ]);
    expect(w.explainer).toBe(
      "Bounty is holding $70.00 for these jobs. You get it, less Bounty's 5% fee, when each is approved."
    );
  });

  it("uses prompt 6's take-home for every amount", () => {
    for (const amount of [0.01, 1, 11.5, 20.7, 25, 33.33, 99.99, 250, 999.99]) {
      const w = describeOnTheWay([{ id: 'x', title: 'Job', amount, posterName: null }])!;
      const youGet = describeTakeHome({ amount, posterName: null, releasesToWallet: true })!.rows.find((r) => r.label === 'You get')!;
      expect(w.jobs[0].net).toBe(youGet.value);
      expect(w.netCents).toBe(Math.round(calculateHunterEarnings(amount).net * 100));
    }
  });

  it('says what each job is waiting on, per state', () => {
    expect(heldJobStage(null)).toBe('working');
    expect(heldJobStage('pending')).toBe('submitted');
    expect(heldJobStage('revision_requested')).toBe('changes_requested');
    expect(heldJobStage('approved')).toBe('working');

    const working = describeOnTheWay([dryCleaning, tap])!;
    expect(working.countLine).toBe('2 jobs · paid when approved');
    expect(working.jobs[0].detail).toBe('Paid when Lee approves your work');

    const mixed = describeOnTheWay([{ ...dryCleaning, submissionStatus: 'pending' }, { ...tap, submissionStatus: 'revision_requested' }])!;
    expect(mixed.countLine).toBe('2 jobs · 1 waiting for approval');
    expect(mixed.jobs[1].detail).toBe('Lee asked for a change');

    const one = describeOnTheWay([{ ...dryCleaning, submissionStatus: 'pending' }])!;
    expect(one.amount).toBe('$23.75');
    expect(one.countLine).toBe('1 job waiting for approval');
    expect(one.explainer).toBe("Bounty is holding $25.00 for this job. You get it, less Bounty's 5% fee, when it is approved.");
  });

  it('is absent when nothing is held, and skips unpriced jobs', () => {
    expect(describeOnTheWay([])).toBeNull();
    expect(describeOnTheWay([{ id: 'h', title: 'Honor', amount: 0, posterName: 'Lee' }])).toBeNull();
    expect(describeOnTheWay([{ ...dryCleaning, posterName: null }])!.jobs[0].detail).toBe('Paid when the poster approves your work');
  });
});

describe('Ready to move', () => {
  it('moves with the existing withdrawal and says the standard one is free', () => {
    expect(READY_TO_MOVE).toEqual({
      label: 'Ready to move',
      button: 'Move to my bank',
      arrival: 'Arrives in 1–3 business days. No fee.',
      afterSetup: 'You can move it to your bank once you set up where your money goes.',
    });
  });
});

describe('payout setup card', () => {
  const base = { loading: false, error: null, isFullyOnboarded: false };
  it('shows only once the check says there is no working payout account', () => {
    expect(shouldShowPayoutSetup(base)).toBe(true);
    expect(shouldShowPayoutSetup({ ...base, isFullyOnboarded: true })).toBe(false);
    expect(shouldShowPayoutSetup({ ...base, loading: true })).toBe(false);
    expect(shouldShowPayoutSetup({ ...base, error: 'Could not reach the server.' })).toBe(false);
  });

  it("names what Stripe asks for, and who Stripe is", () => {
    const fresh = describePayoutSetup(false);
    expect(fresh.title).toBe('Set up where your money goes');
    expect(fresh.time).toBe('About 5 minutes.');
    expect(fresh.who).toBe('Bounty uses Stripe, a payments company, to send it.');
    for (const need of ['date of birth', 'home address', 'last 4 digits of your Social Security number', 'routing and account numbers', 'phone']) {
      expect(PAYOUT_SETUP_NEEDS).toContain(need);
    }
    expect(describePayoutSetup(true).title).toBe('Finish setting up where your money goes');
  });
});

describe('section order', () => {
  it('puts the helper side first for helpers and shows paying only to posters', () => {
    expect(walletSections({ helperActivity: true, hasPosted: false })).toEqual(['helper']);
    expect(walletSections({ helperActivity: true, hasPosted: true })).toEqual(['helper', 'paying']);
    expect(walletSections({ helperActivity: false, hasPosted: true })).toEqual(['paying']);
    expect(walletSections({ helperActivity: false, hasPosted: false })).toEqual(['helper']);
  });
});

describe('history labels (E2E-18)', () => {
  const tx = (over: Partial<WalletTransactionRecord> & { details?: WalletTransactionRecord['details'] }): WalletTransactionRecord => ({
    id: 't',
    type: 'release',
    amount: 23.75,
    date: new Date('2026-11-29T15:00:00Z'),
    details: {},
    ...over,
  });
  const jobs = new Map([['b2f8c0e0-1111-4222-8333-444455556666', { title: 'Pick up my dry cleaning', posterName: 'Lee Wright' }]]);

  it('names the job and who paid instead of the raw id', () => {
    const row = describeHistoryRow(
      tx({ details: { title: 'Payment for bounty b2f8c0e0-1111-4222-8333-444455556666', bounty_id: 'b2f8c0e0-1111-4222-8333-444455556666' } }),
      jobs,
      NOW
    );
    expect(row).toEqual({ title: 'Paid for: Pick up my dry cleaning', detail: 'Paid by Lee · Today', amount: '+$23.75', positive: true });
  });

  it('never prints an id, even when the job could not be read', () => {
    const row = describeHistoryRow(
      tx({ details: { title: 'Payment for bounty b2f8c0e0-1111-4222-8333-444455556666', bounty_id: 'b2f8c0e0-1111-4222-8333-444455556666' } }),
      new Map(),
      NOW
    );
    expect(row.title).toBe('Paid for: a job');
    expect(row.detail).toBe('Today');
    expect(titleFromDescription('Refund for bounty b2f8c0e0-1111-4222-8333-444455556666: cancelled')).toBeNull();
  });

  it('labels the other rows plainly', () => {
    const at = (type: WalletTransactionRecord['type'], amount: number, title?: string) =>
      describeHistoryRow(tx({ type, amount, details: { title } }), new Map(), NOW);
    expect(at('escrow', -25, 'Escrow for bounty: Mow my lawn')).toMatchObject({ title: 'Held for: Mow my lawn', amount: '−$25.00' });
    expect(at('refund', 25, 'Refund for bounty: Mow my lawn')).toMatchObject({ title: 'Refund: Mow my lawn' });
    expect(at('deposit', 50).title).toBe('Added money');
    expect(at('withdrawal', -20).title).toBe('Moved to your bank');
    expect(describeHistoryRow(tx({ date: new Date('2026-11-28T15:00:00Z') }), new Map(), NOW).detail).toBe('Yesterday');
  });

  it('uses no jargon in any label', () => {
    const types: WalletTransactionRecord['type'][] = ['deposit', 'withdrawal', 'bounty_posted', 'bounty_completed', 'bounty_received', 'escrow', 'release', 'refund', 'platform_fee'];
    for (const type of types) {
      const row = describeHistoryRow(tx({ type, details: { title: 'Escrow for bounty: Mow my lawn' } }), new Map(), NOW);
      expect(`${row.title} ${row.detail}`).not.toMatch(JARGON);
    }
  });
});
