/**
 * Deleting an account, in words: what has to be settled first, and what goes.
 *
 * The server decides what stands in the way (fn_account_deletion_blockers,
 * through GET /auth/delete-account). This says it plainly and points at the
 * screen where the person can do something about it.
 */
import { MIN_WITHDRAWAL_AMOUNT } from '../constants';

export interface DeletionReason {
  code:
    | 'job_as_poster'
    | 'job_as_helper'
    | 'open_dispute'
    | 'money_held'
    | 'withdrawal_pending'
    | 'balance'
    | 'balance_owed'
    // A newer server may know reasons this version doesn't.
    | (string & {});
  count?: number;
  amount?: number;
  withdrawable?: number;
  titles?: string[];
}

export interface DeletionCheck {
  reasons: DeletionReason[];
  /** Posted jobs with nobody hired. Deleting takes them down. */
  openJobs: number;
  /** Offers on other people's jobs still waiting for an answer. */
  pendingOffers: number;
  /** Under $1 left in the wallet: too little to pay out, so it is given up. */
  givenUp: number;
}

const money = (n: number | undefined) => `$${(Number(n) || 0).toFixed(2)}`;
const title = (r: DeletionReason) => (r.count === 1 && r.titles?.[0] ? `“${r.titles[0]}”` : null);

function balanceLine(r: DeletionReason): string {
  const total = Number(r.amount) || 0;
  const earned = Math.min(Number(r.withdrawable) || 0, total);
  const added = total - earned;
  if (earned < MIN_WITHDRAWAL_AMOUNT) {
    return `You have ${money(total)} in your wallet that can't be withdrawn from the app. Contact us and we'll get it to you.`;
  }
  if (added >= 1) {
    return `You have ${money(total)} in your wallet. Withdraw ${money(earned)}, and contact us about the ${money(added)} you added.`;
  }
  return `You have ${money(total)} in your wallet. Withdraw it first.`;
}

function line(r: DeletionReason): string {
  const one = title(r);
  const n = r.count ?? 0;
  switch (r.code) {
    case 'job_as_poster':
      return one ? `${one} is still in progress. Finish or cancel it first.` : `You have ${n} jobs in progress. Finish or cancel them first.`;
    case 'job_as_helper':
      return one ? `You're working on ${one}. Finish it, or ask to cancel, first.` : `You're working on ${n} jobs. Finish them, or ask to cancel, first.`;
    case 'open_dispute':
      return one ? `The dispute on ${one} hasn't been decided yet.` : `${n} disputes haven't been decided yet.`;
    case 'money_held':
      return `${money(r.amount)} is still held for ${one ?? `${n} jobs`}. Contact us to get it back.`;
    case 'withdrawal_pending':
      return `${money(r.amount)} is on its way to your bank. Wait until it arrives.`;
    case 'balance':
      return balanceLine(r);
    case 'balance_owed':
      return `Your wallet is ${money(r.amount)} below zero. Contact us to settle it.`;
    default:
      return 'Something on your account needs to be settled. Contact us.';
  }
}

export type DeletionNextStep = 'jobs' | 'wallet' | null;

function nextStep(reasons: DeletionReason[]): DeletionNextStep {
  for (const r of reasons) {
    if (r.code === 'job_as_poster' || r.code === 'job_as_helper') return 'jobs';
    if (r.code === 'withdrawal_pending') return 'wallet';
    if (r.code === 'balance' && (Number(r.withdrawable) || 0) >= MIN_WITHDRAWAL_AMOUNT) return 'wallet';
  }
  return null;
}

/** For the dialog that says why the account can't go yet. */
export function deletionBlockedCopy(reasons: DeletionReason[]): {
  title: string;
  message: string;
  nextStep: DeletionNextStep;
} {
  const lines = reasons.map(line);
  return {
    title: "You can't delete your account yet",
    message: lines.length === 1 ? lines[0] : lines.map(l => `• ${l}`).join('\n\n'),
    nextStep: nextStep(reasons),
  };
}

/** For the confirmation: only what this person would actually lose. */
export function deletionConfirmCopy(check: Pick<DeletionCheck, 'openJobs' | 'pendingOffers' | 'givenUp'>): string {
  const lines = ['Your profile, messages and wallet history'];
  if (check.openJobs > 0) {
    lines.push(check.openJobs === 1 ? 'Your open job, which will be taken down' : `Your ${check.openJobs} open jobs, which will be taken down`);
  }
  if (check.pendingOffers > 0) {
    lines.push(check.pendingOffers === 1 ? 'The offer you have waiting' : `The ${check.pendingOffers} offers you have waiting`);
  }
  if (check.givenUp > 0) lines.push(`The ${money(check.givenUp)} left in your wallet, which is too little to pay out`);
  return `This can't be undone. You'll lose:\n\n${lines.map(l => `• ${l}`).join('\n')}`;
}
