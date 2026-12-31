/**
 * Thread per job: the job thread shows THIS job's conversation with the
 * person, never another job's (Whole-Job Test 2026-11-24).
 */
jest.mock('expo-router', () => ({ useFocusEffect: jest.fn() }));
jest.mock('lib/supabase', () => ({ supabase: {} }));
jest.mock('lib/services/bounty-request-service', () => ({ bountyRequestService: {} }));
jest.mock('lib/services/bounty-service', () => ({ bountyService: {} }));
jest.mock('lib/services/cancellation-service', () => ({ cancellationService: {} }));
jest.mock('lib/services/completion-service', () => ({ completionService: {} }));
jest.mock('lib/services/dispute-service', () => ({ disputeService: {} }));
jest.mock('lib/services/supabase-messaging', () => ({}));
jest.mock('lib/services/userProfile', () => ({ userProfileService: {} }));
jest.mock('lib/services/bounty-payments-service', () => ({ getBountyPaymentSettlementStates: jest.fn() }));

import { findPairConversation } from '../../../hooks/useBountyThread';
import type { Conversation } from '../../../lib/types';

const conv = (id: string, bountyId: string | null, participantIds = ['lee', 'ray']): Conversation =>
  ({ id, bountyId: bountyId ?? undefined, isGroup: false, name: '', participantIds }) as Conversation;

describe('findPairConversation', () => {
  it('returns this job’s thread with them', () => {
    expect(findPairConversation([conv('dry', 'b-dry'), conv('tap', 'b-tap')], 'lee', 'ray', 'b-tap')?.id).toBe('tap');
  });

  it('never falls back to another job’s thread (or an untagged one) when this job has none', () => {
    expect(findPairConversation([conv('dry', 'b-dry'), conv('dm', null)], 'lee', 'ray', 'b-tap')).toBeNull();
  });

  it('never returns someone else’s thread on the same job', () => {
    expect(findPairConversation([conv('x', 'b-tap', ['lee', 'zed'])], 'lee', 'ray', 'b-tap')).toBeNull();
  });
});
