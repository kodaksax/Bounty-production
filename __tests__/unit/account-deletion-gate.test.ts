/**
 * Deleting an account while money or another person depends on it (#1163).
 *
 * The database rules are in scripts/verify-account-deletion-gate-pglite.mjs.
 * Here: what people are told, and that the endpoint can't skip the check.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { deletionBlockedCopy, deletionConfirmCopy } from '../../lib/utils/account-deletion-copy';
import { describeDeletionBlock, readDeletionCheck } from '../../supabase/functions/_shared/account-deletion';

const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf8');
const migration = read('supabase/migrations/20261216120000_account_deletion_gate.sql');
const edge = read('supabase/functions/auth/index.ts');

describe('what the person is told', () => {
  it.each([
    ['one job', { code: 'job_as_poster', count: 1, titles: ['Move a couch'] }, '“Move a couch” is still in progress. Finish or cancel it first.', 'jobs'],
    ['several jobs', { code: 'job_as_helper', count: 3, titles: ['A', 'B', 'C'] }, "You're working on 3 jobs. Finish them, or ask to cancel, first.", 'jobs'],
    ['a dispute', { code: 'open_dispute', count: 1, titles: ['Paint'] }, "The dispute on “Paint” hasn't been decided yet.", null],
    ['held money', { code: 'money_held', count: 1, amount: 16, titles: ['Paint'] }, '$16.00 is still held for “Paint”. Contact us to get it back.', null],
    ['a payout on its way', { code: 'withdrawal_pending', count: 1, amount: 30 }, '$30.00 is on its way to your bank. Wait until it arrives.', 'wallet'],
    ['a wallet below zero', { code: 'balance_owed', amount: 5 }, 'Your wallet is $5.00 below zero. Contact us to settle it.', null],
    ['something this version does not know', { code: 'tax_form_due' }, 'Something on your account needs to be settled. Contact us.', null],
  ])('%s', (_name, reason, message, nextStep) => {
    expect(deletionBlockedCopy([reason])).toEqual({ title: "You can't delete your account yet", message, nextStep });
  });

  describe('money in the wallet only sends people to withdraw what they can withdraw', () => {
    it('all of it', () => {
      expect(deletionBlockedCopy([{ code: 'balance', amount: 52, withdrawable: 52 }])).toMatchObject({
        message: 'You have $52.00 in your wallet. Withdraw it first.', nextStep: 'wallet',
      });
    });
    it('part of it was added, not earned', () => {
      expect(deletionBlockedCopy([{ code: 'balance', amount: 52, withdrawable: 30 }])).toMatchObject({
        message: 'You have $52.00 in your wallet. Withdraw $30.00, and contact us about the $22.00 you added.', nextStep: 'wallet',
      });
    });
    it.each([[4, 4], [20, 0], [12, 9.99]])('below the $10 minimum (%d, %d withdrawable): support, not a button that refuses', (amount, withdrawable) => {
      const copy = deletionBlockedCopy([{ code: 'balance', amount, withdrawable }]);
      expect(copy.message).toContain("can't be withdrawn from the app");
      expect(copy.nextStep).toBeNull();
    });
  });

  it('lists several things and points at the first one that can be done here', () => {
    const copy = deletionBlockedCopy([
      { code: 'open_dispute', count: 1, titles: ['Paint'] },
      { code: 'balance', amount: 40, withdrawable: 40 },
    ]);
    expect(copy.message.split('\n\n')).toHaveLength(2);
    expect(copy.nextStep).toBe('wallet');
  });

  it('the confirmation names only what this person would lose', () => {
    expect(deletionConfirmCopy({ openJobs: 0, pendingOffers: 0, givenUp: 0 })).toBe(
      "This can't be undone. You'll lose:\n\n• Your profile, messages and wallet history"
    );
    const full = deletionConfirmCopy({ openJobs: 2, pendingOffers: 1, givenUp: 0.34 });
    expect(full).toContain('Your 2 open jobs, which will be taken down');
    expect(full).toContain('The offer you have waiting');
    expect(full).toContain('The $0.34 left in your wallet, which is too little to pay out');
  });
});

describe('the endpoint', () => {
  const handler = edge.slice(edge.indexOf("subPath === '/delete-account'"));

  it('checks before it touches anything, and stops on "don\'t know"', () => {
    const asks = handler.indexOf('const found = await check()');
    const unknown = handler.indexOf("error: 'deletion_check_failed'");
    const refuses = handler.indexOf('return blocked(found)');
    const firstWrite = handler.indexOf('.update({ created_by: null })');
    const deletes = handler.indexOf('admin.deleteUser(userId)');
    expect([asks, unknown, refuses, firstWrite, deletes].every(i => i > 0)).toBe(true);
    expect(asks).toBeLessThan(unknown);
    expect(unknown).toBeLessThan(refuses);
    expect(refuses).toBeLessThan(firstWrite);
    expect(firstWrite).toBeLessThan(deletes);
  });

  it('answers a GET before any write', () => {
    expect(handler.indexOf("if (req.method === 'GET') return")).toBeLessThan(handler.indexOf('.update({ created_by: null })'));
  });

  it('never deletes only the profile and calls it done', () => {
    expect(handler).not.toMatch(/from\('profiles'\)\s*\.delete\(/);
    expect(handler).not.toContain('partial_deletion');
    expect(handler.match(/success: true/g)).toHaveLength(1);
  });

  it('an unreadable answer from the database is not an empty list', () => {
    for (const bad of [null, undefined, 'x', {}, { reasons: 'none' }, []]) expect(readDeletionCheck(bad)).toBeNull();
    expect(readDeletionCheck({ reasons: [] })).toEqual({ reasons: [], open_jobs: 0, pending_offers: 0, given_up: 0 });
  });

  it('gives older app versions, which print it as it is, a message that makes sense', () => {
    expect(
      describeDeletionBlock([
        { code: 'job_as_helper', count: 1, titles: ['Move a couch'] },
        { code: 'balance', amount: 12.5 },
      ])
    ).toBe("Your account was not deleted. First:\n• Finish “Move a couch”, or ask to cancel.\n• Withdraw the $12.50 in your wallet, or contact support if you can't.");
  });

  it('every reason the database can give has words in both places', () => {
    const codes = [...new Set([...migration.matchAll(/'code', '(\w+)'/g)].map(m => m[1]))];
    expect(codes.sort()).toEqual(['balance', 'balance_owed', 'job_as_helper', 'job_as_poster', 'money_held', 'open_dispute', 'withdrawal_pending']);
    for (const code of codes) {
      expect(deletionBlockedCopy([{ code, count: 1, amount: 1, titles: ['X'] }]).message).not.toContain('Something on your account');
      expect(describeDeletionBlock([{ code, count: 1, amount: 1, titles: ['X'] }])).not.toContain('Contact support about your account.');
    }
  });
});

describe('the trigger', () => {
  it('asks inside the delete, and no longer hides a failed step', () => {
    const trigger = migration.slice(migration.indexOf('FUNCTION public.handle_user_deletion_cleanup()'));
    expect(trigger).toContain('fn_account_deletion_blockers(v_user_id)');
    expect(trigger).not.toMatch(/WHEN OTHERS/i);
  });
});
