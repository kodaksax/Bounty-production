/**
 * The poster's reward control (GitHub #1078): reads what may change and
 * changes it, through the two RPCs in migration 20261207120000. Every rule is
 * enforced there (and again by the a01_bounties_guard_reward_change trigger);
 * this file only moves data.
 */
import { supabase } from 'lib/supabase';
import type { RewardLockReason, RewardStatus } from 'lib/utils/reward-change';

const num = (v: unknown, fallback = 0) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
};

export const bountyRewardService = {
  async getStatus(bountyId: string): Promise<RewardStatus> {
    const { data, error } = await supabase.rpc('rpc_bounty_reward_status', { p_bounty_id: bountyId });
    if (error) throw error;
    const d = (data ?? {}) as Record<string, unknown>;
    return {
      amount: num(d.amount),
      minimumAmount: num(d.minimum_amount, 5),
      maximumAmount: num(d.maximum_amount, 10000),
      pendingOffers: num(d.pending_offers),
      lockedReason: (d.locked_reason as RewardLockReason | null) ?? null,
      canRaise: d.can_raise === true,
      canLower: d.can_lower === true,
    };
  },

  /** Throws the PostgREST error on refusal; describeRewardError turns it into words. */
  async setReward(
    bountyId: string,
    amount: number,
    expectedAmount: number
  ): Promise<{ amount: number; previousAmount: number; changed: boolean }> {
    const { data, error } = await supabase.rpc('rpc_set_bounty_reward', {
      p_bounty_id: bountyId,
      p_amount: amount,
      p_expected_amount: expectedAmount,
    });
    if (error) throw error;
    const d = (data ?? {}) as Record<string, unknown>;
    return { amount: num(d.amount), previousAmount: num(d.previous_amount), changed: d.changed === true };
  },
};
