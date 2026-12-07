/**
 * The poster's "Change reward" control (GitHub #1078): stepping, parsing what
 * they type, and the words for every state. The rules themselves are the
 * server's (rpc_set_bounty_reward / fn_bounty_reward_block_reason, migration
 * 20261207120000); this only avoids offering what the server would refuse and
 * says why in plain words.
 *
 *  - Open job, nobody chosen, no money taken yet: raise or lower. The poster
 *    pays the reward when they choose someone, so nothing is charged or
 *    refunded now.
 *  - Someone has a pending offer: raise only (they offered at this reward).
 *  - Someone chosen, money already held, or the job ended: locked, with why.
 */
import { calculateHunterEarnings } from '../constants/fees';
import { formatJobAmount } from '../my-jobs/format';

export const REWARD_STEP = 5;

export type RewardLockReason = 'hired' | 'funds_held' | 'not_open' | 'honor' | 'not_found';

export interface RewardStatus {
  amount: number;
  minimumAmount: number;
  maximumAmount: number;
  pendingOffers: number;
  lockedReason: RewardLockReason | null;
  canRaise: boolean;
  canLower: boolean;
}

const money = (n: number) => formatJobAmount(n);

/** The next multiple of REWARD_STEP up or down, kept within [min, max]. 82 → 85 / 80. */
export function stepReward(current: number, direction: 1 | -1, limits: { min: number; max: number }): number {
  const cents = Math.round(current * 100);
  const stepCents = REWARD_STEP * 100;
  const onStep = cents % stepCents === 0;
  let next: number;
  if (direction === 1) next = onStep ? cents + stepCents : Math.ceil(cents / stepCents) * stepCents;
  else next = onStep ? cents - stepCents : Math.floor(cents / stepCents) * stepCents;
  return Math.min(limits.max, Math.max(limits.min, next / 100));
}

/** "$1,250.50" / "95" / "95.5" → 95.5; null for anything that isn't dollars and cents. */
export function parseRewardInput(text: string): number | null {
  const cleaned = text.replace(/[$,\s]/g, '');
  if (!/^\d{1,6}(?:\.\d{0,2})?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

/** Why the new amount can't be saved, before asking the server. Null when it can. */
export function checkNewReward(amount: number | null, current: number, status: RewardStatus): string | null {
  if (amount === null) return 'Enter an amount in dollars, like 85 or 85.50.';
  if (amount < status.minimumAmount) return `The reward has to be at least ${money(status.minimumAmount)}.`;
  if (amount > status.maximumAmount) return `The reward can be up to ${money(status.maximumAmount)}.`;
  if (amount < current && !status.canLower) return lowerBlockedText(status.pendingOffers);
  if (amount > current && !status.canRaise) return 'The reward can’t change right now.';
  return null;
}

function lowerBlockedText(pendingOffers: number): string {
  const who = pendingOffers === 1 ? 'Someone has offered' : `${pendingOffers} people have offered`;
  return `${who} to do this for the current reward, so it can’t go lower. You can still raise it, or lower it once you’ve answered their offers.`;
}

/** The line under the stepper while they choose. */
export function describeRewardHint(status: RewardStatus): string {
  if (status.pendingOffers > 0) return lowerBlockedText(status.pendingOffers);
  return `At least ${money(status.minimumAmount)}. You pay the reward when you choose someone, not now.`;
}

/** What the confirm step says will happen. Nothing here charges or refunds. */
export function describeRewardChange(from: number, to: number, pendingOffers: number): { title: string; lines: string[] } {
  const up = to > from;
  const takeHome = calculateHunterEarnings(to).net;
  const lines = [
    `Your helper will get ${money(takeHome)} after Bounty’s fee.`,
    'You pay the new reward when you choose someone. Nothing is charged now.',
  ];
  if (up && pendingOffers > 0) {
    lines.push(
      pendingOffers === 1
        ? 'The person who already offered will see the higher reward.'
        : `The ${pendingOffers} people who already offered will see the higher reward.`
    );
  }
  return { title: `Change the reward from ${money(from)} to ${money(to)}?`, lines };
}

export function describeRewardSaved(to: number): string {
  return `Reward changed to ${money(to)}. Everyone looking at this job now sees it.`;
}

/** Why the reward is locked, and what the poster can do instead. */
export function describeRewardLock(reason: RewardLockReason): { title: string; text: string } {
  switch (reason) {
    case 'hired':
      return {
        title: 'The reward is set',
        text: 'You chose your helper at this reward, so it can’t change. If the job changed, message them, or tap Help to sort it out.',
      };
    case 'funds_held':
      return {
        title: 'The reward is set',
        text: 'The money for this job is already held at this reward, so it can’t change here. To pay a different amount, take this job down (you get the money back) and post it again.',
      };
    case 'honor':
      return { title: 'This job is for honor', text: 'There’s no money reward on this job.' };
    default:
      return { title: 'The reward is set', text: 'This job has ended, so its reward stays as it was.' };
  }
}

/** The server's refusal (an error from rpc_set_bounty_reward) in plain words. */
export function describeRewardError(error: unknown, minimumAmount: number): string {
  const e = (error ?? {}) as { message?: string; details?: string; code?: string };
  const text = `${e.message ?? ''} ${e.details ?? ''}`;
  if (/changed_elsewhere/.test(text)) return 'The reward was changed somewhere else. Check the new amount and try again.';
  if (/below_minimum/.test(text)) return `The reward has to be at least ${money(Number(e.details) || minimumAmount)}.`;
  if (/lower_with_offers/.test(text)) return 'Someone offered while you were changing it, so the reward can’t go lower now. You can still raise it.';
  if (/hired/.test(text)) return describeRewardLock('hired').text;
  if (/funds_held/.test(text)) return describeRewardLock('funds_held').text;
  if (/bounty_reward_locked: honor/.test(text)) return describeRewardLock('honor').text;
  if (/not_open/.test(text)) return describeRewardLock('not_open').text;
  // assert_account_active: retrying can't help, so never "check your connection".
  if (/account_(?:banned|suspended|inactive)/.test(text)) {
    return 'Your account can’t change jobs right now. Contact support if you think this is a mistake.';
  }
  // The posting-policy trigger (a minimum raised after the sheet opened).
  const policyMin = text.match(/below the (\S+) minimum/);
  if (policyMin) return `The reward has to be at least ${money(Number(policyMin[1]) || minimumAmount)}.`;
  if (/not_owner/.test(text)) return 'Only the person who posted this job can change its reward.';
  if (/bounty_reward_invalid/.test(text)) return 'Enter an amount in dollars, like 85 or 85.50.';
  return 'We couldn’t change the reward. Check your connection and try again.';
}
