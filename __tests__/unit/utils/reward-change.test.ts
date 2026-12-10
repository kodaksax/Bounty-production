import {
  checkNewReward,
  describeRewardChange,
  describeRewardError,
  describeRewardHint,
  describeRewardLock,
  parseRewardInput,
  stepReward,
  type RewardStatus,
} from '../../../lib/utils/reward-change';

const OPEN: RewardStatus = {
  amount: 80,
  minimumAmount: 5,
  maximumAmount: 10000,
  pendingOffers: 0,
  lockedReason: null,
  canRaise: true,
  canLower: true,
};
const WITH_OFFERS: RewardStatus = { ...OPEN, pendingOffers: 2, canLower: false };

describe('stepReward', () => {
  it('moves in $5 steps and snaps odd amounts to the next step', () => {
    expect(stepReward(80, 1, { min: 5, max: 10000 })).toBe(85);
    expect(stepReward(80, -1, { min: 5, max: 10000 })).toBe(75);
    expect(stepReward(82, 1, { min: 5, max: 10000 })).toBe(85);
    expect(stepReward(82, -1, { min: 5, max: 10000 })).toBe(80);
    expect(stepReward(82.5, -1, { min: 5, max: 10000 })).toBe(80);
  });

  it('stays inside the limits', () => {
    expect(stepReward(5, -1, { min: 5, max: 10000 })).toBe(5);
    expect(stepReward(9998, 1, { min: 5, max: 10000 })).toBe(10000);
    // With offers pending the floor is the current reward.
    expect(stepReward(80, -1, { min: 80, max: 10000 })).toBe(80);
  });
});

describe('parseRewardInput', () => {
  it.each([
    ['95', 95],
    ['$95', 95],
    ['1,250.50', 1250.5],
    ['85.5', 85.5],
    [' 85 ', 85],
  ])('%j -> %j', (text, value) => expect(parseRewardInput(text)).toBe(value));

  it.each(['', 'abc', '85.555', '-5', '1e3', '85..5'])('%j is not an amount', (text) =>
    expect(parseRewardInput(text)).toBeNull()
  );
});

describe('checkNewReward', () => {
  it('accepts raises and lowers on an open job with no offers', () => {
    expect(checkNewReward(95, 80, OPEN)).toBeNull();
    expect(checkNewReward(60, 80, OPEN)).toBeNull();
  });

  it('refuses under the minimum, over the maximum and non-amounts', () => {
    expect(checkNewReward(4.99, 80, OPEN)).toBe('The reward has to be at least $5.');
    expect(checkNewReward(10000.01, 80, OPEN)).toBe('The reward can be up to $10,000.');
    expect(checkNewReward(null, 80, OPEN)).toMatch(/Enter an amount/);
  });

  it('allows raising but not lowering while people have offered', () => {
    expect(checkNewReward(100, 80, WITH_OFFERS)).toBeNull();
    expect(checkNewReward(70, 80, WITH_OFFERS)).toBe(
      '2 people have offered to do this for the current reward, so it can’t go lower. You can still raise it, or lower it once you’ve answered their offers.'
    );
  });
});

describe('copy', () => {
  it('says nothing is charged now, and the helper take-home at 8%', () => {
    const change = describeRewardChange(80, 100, 0);
    expect(change.title).toBe('Change the reward from $80 to $100?');
    expect(change.lines).toEqual([
      'Your helper will get $92 after Bounty’s fee.',
      'You pay the new reward when you choose someone. Nothing is charged now.',
    ]);
  });

  it('tells a raiser that the people who offered will see it', () => {
    expect(describeRewardChange(80, 100, 1).lines[2]).toBe('The person who already offered will see the higher reward.');
  });

  it('hints at the minimum, or at the offers', () => {
    expect(describeRewardHint(OPEN)).toBe('At least $5. You pay the reward when you choose someone, not now.');
    expect(describeRewardHint({ ...WITH_OFFERS, pendingOffers: 1 })).toMatch(/^Someone has offered/);
  });

  it('explains each lock with what to do instead', () => {
    expect(describeRewardLock('hired').text).toMatch(/You chose your helper at this reward/);
    expect(describeRewardLock('funds_held').text).toMatch(/take this job down \(you get the money back\) and post it again/);
    expect(describeRewardLock('not_open').text).toMatch(/ended/);
  });

  it("turns the server's refusals into words", () => {
    expect(describeRewardError({ message: 'bounty_reward_changed_elsewhere', details: '95' }, 5)).toMatch(/changed somewhere else/);
    expect(describeRewardError({ message: 'bounty_reward_below_minimum', details: '10' }, 5)).toBe('The reward has to be at least $10.');
    expect(describeRewardError({ message: 'bounty_reward_locked: lower_with_offers', details: 'lower_with_offers' }, 5)).toMatch(/Someone offered while/);
    expect(describeRewardError({ message: 'bounty_reward_locked: hired', details: 'hired' }, 5)).toMatch(/You chose your helper/);
    expect(describeRewardError({ message: 'bounty_reward_not_owner', code: '42501' }, 5)).toMatch(/Only the person who posted/);
    expect(describeRewardError(new Error('Network request failed'), 5)).toMatch(/Check your connection/);
    expect(describeRewardError({ message: 'bounty_reward_locked: honor', details: 'honor' }, 5)).toBe('There’s no money reward on this job.');
    expect(describeRewardError({ message: 'account_suspended', code: '42501' }, 5)).toMatch(/^Your account can’t change jobs right now/);
    expect(describeRewardError({ message: 'bounty amount 4 is below the 10 minimum' }, 5)).toBe('The reward has to be at least $10.');
  });
});
