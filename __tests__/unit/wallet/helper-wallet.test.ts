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
  ON_THE_WAY_EMPTY,
  PAYOUT_SETUP_NEEDS,
  payoutSetupAmount,
  READY_TO_MOVE,
  TO_YOUR_BANK,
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
  it('is $64.40 for $25 + $45 held, after the 8% fee, with each job named', () => {
    const w = describeOnTheWay([
      { ...dryCleaning, submissionStatus: 'pending' },
      { ...tap, submissionStatus: 'pending' },
    ])!;
    expect(w.label).toBe('On the way to you');
    expect(w.amount).toBe('$64.40');
    expect(w.countLine).toBe('2 jobs waiting for approval');
    expect(w.jobs.map((j) => [j.title, j.net, j.detail])).toEqual([
      ['Pick up my dry cleaning', '$23.00', 'Waiting for Lee to approve'],
      ['Fix a dripping kitchen tap', '$41.40', 'Waiting for Lee to approve'],
    ]);
    expect(w.explainer).toBe(
      "Bounty is holding $70.00 for these jobs. You get it, less Bounty's 8% fee, when each is approved."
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
    // Approved but still held: the money is being sent, not waiting on approval.
    expect(heldJobStage('approved')).toBe('releasing');

    const working = describeOnTheWay([dryCleaning, tap])!;
    expect(working.countLine).toBe('2 jobs · paid when approved');
    expect(working.jobs[0].detail).toBe('Paid when Lee approves your work');

    const mixed = describeOnTheWay([{ ...dryCleaning, submissionStatus: 'pending' }, { ...tap, submissionStatus: 'revision_requested' }])!;
    expect(mixed.countLine).toBe('2 jobs · 1 waiting for approval');
    expect(mixed.jobs[1].detail).toBe('Lee asked for a change');

    const one = describeOnTheWay([{ ...dryCleaning, submissionStatus: 'pending' }])!;
    expect(one.amount).toBe('$23.00');
    expect(one.countLine).toBe('1 job waiting for approval');
    expect(one.explainer).toBe("Bounty is holding $25.00 for this job. You get it, less Bounty's 8% fee, when it is approved.");
  });

  // REGRESSION (Whole-Job Test rerun 2026-11-29): an approved v2 job whose
  // transfer hasn't landed is still on its way, not gone.
  it('keeps an approved job whose money is still being sent', () => {
    const w = describeOnTheWay([{ ...tap, releasing: true }])!;
    expect(w.amount).toBe('$41.40');
    expect(w.countLine).toBe('1 job approved · on the way to your wallet');
    expect(w.jobs[0].detail).toBe('Lee approved. Bounty is sending it to your wallet');
    const mixed = describeOnTheWay([{ ...tap, releasing: true }, { ...dryCleaning, submissionStatus: 'pending' }])!;
    expect(mixed.amount).toBe('$64.40');
    expect(mixed.countLine).toBe('2 jobs · 1 waiting for approval');
    // An approved submission on a held job never reads "Paid when Lee approves".
    const approved = describeOnTheWay([{ ...tap, submissionStatus: 'approved' }])!;
    expect(approved.jobs[0].detail).toBe('Lee approved. Bounty is sending it to your wallet');
    expect(approved.jobs[0].detail).not.toMatch(/when Lee approves/);
  });

  it('has a $0.00 line that says where a first job will show', () => {
    expect(ON_THE_WAY_EMPTY).toEqual({
      label: 'On the way to you',
      amount: '$0.00',
      countLine: "Nothing yet. When someone hires you, what you'll get shows here.",
    });
  });

  it('is absent when nothing is held, and skips unpriced jobs', () => {
    expect(describeOnTheWay([])).toBeNull();
    expect(describeOnTheWay([{ id: 'h', title: 'Honor', amount: 0, posterName: 'Lee' }])).toBeNull();
    expect(describeOnTheWay([{ ...dryCleaning, posterName: null }])!.jobs[0].detail).toBe('Paid when the poster approves your work');
  });
});

describe('Ready to take out, and how it reaches your bank', () => {
  it('moves with the existing withdrawal and says the standard one is free', () => {
    expect(READY_TO_MOVE).toEqual({
      label: 'Ready to take out',
      button: 'Move to my bank',
      arrival: 'Arrives in 1–3 business days. No fee.',
      afterSetup: 'You can move it to your bank once you add your bank below.',
    });
    expect(TO_YOUR_BANK).toEqual({
      label: 'How it reaches your bank',
      text: 'Tap Move to my bank. It arrives in 1–3 business days. No fee.',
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

  // REGRESSION (Whole-Job Test rerun 2026-11-29): "Stripe Connect Required ·
  // Complete Onboarding" stopped 2 of 2 first-time helpers.
  it('says "Add your bank so we can send your $X", what the step is and how long it takes', () => {
    const fresh = describePayoutSetup(false, '$64.40');
    expect(fresh.label).toBe('How it reaches your bank');
    expect(fresh.title).toBe('Add your bank so we can send your $64.40');
    expect(fresh.time).toBe('Takes about 5 minutes, once. After that, money you move arrives in 1–3 business days.');
    expect(fresh.who).toBe('Stripe, the payments company Bounty uses, asks for these to check it’s you and to send money to your bank.');
    expect(fresh.button).toBe('Add my bank');
    for (const need of ['date of birth', 'home address', 'last 4 digits of your Social Security number', 'routing and account numbers', 'phone']) {
      expect(PAYOUT_SETUP_NEEDS).toContain(need);
    }
    expect(describePayoutSetup(false).title).toBe('Add your bank so we can pay you');
    expect(describePayoutSetup(true, '$23.00').title).toBe('Finish adding your bank so we can send your $23.00');
    expect(describePayoutSetup(true).button).toBe('Finish adding my bank');
    for (const c of [describePayoutSetup(false, '$1.00'), describePayoutSetup(true)]) {
      expect(Object.values(c).join(' ')).not.toMatch(/Stripe Connect|onboarding|escrow|hunter/i);
    }
  });

  it('names an amount only when there is one', () => {
    expect(payoutSetupAmount(6440)).toBe('$64.40');
    expect(payoutSetupAmount(0)).toBeNull();
    expect(payoutSetupAmount(null)).toBeNull();
    expect(payoutSetupAmount(Number.NaN)).toBeNull();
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
