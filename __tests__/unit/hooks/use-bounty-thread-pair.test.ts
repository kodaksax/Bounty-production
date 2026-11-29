/**
 * Thread per job: the job thread shows THIS job's conversation with the
 * person, never another job's (Whole-Job Test 2026-11-24), and links to their
 * other jobs that are still going.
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
jest.mock('lib/services/pair-jobs', () => ({ fetchPairJobs: jest.fn() }));

import { findPairConversation, otherOpenPairJobs } from '../../../hooks/useBountyThread';
import type { Conversation } from '../../../lib/types';
import type { PairJob } from '../../../lib/messaging/pair-job-threads';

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

describe('otherOpenPairJobs', () => {
  const job = (bountyId: string, over: Partial<PairJob> = {}): PairJob => ({
    bountyId,
    title: bountyId,
    status: 'in_progress',
    acceptedBy: 'ray',
    posterId: 'lee',
    createdAt: '2026-11-24T10:00:00Z',
    ...over,
  });

  it('lists their other jobs that are still going, newest first, with the viewer’s side on each', () => {
    const threads = [conv('tap', 'b-tap'), conv('dry', 'b-dry'), conv('rake', 'b-rake'), conv('mine', 'b-mine'), conv('dm', null)];
    const jobs = [
      job('b-tap'),
      job('b-dry', { createdAt: '2026-11-24T11:00:00Z' }),
      job('b-rake', { status: 'completed' }),
      // Ray posted this one and Lee is doing it.
      job('b-mine', { posterId: 'ray', acceptedBy: 'lee', createdAt: '2026-11-20T10:00:00Z' }),
    ];
    expect(otherOpenPairJobs(threads, jobs, 'ray', 'b-tap')).toEqual([
      { bountyId: 'b-dry', title: 'b-dry', role: 'hunter' },
      { bountyId: 'b-mine', title: 'b-mine', role: 'poster' },
    ]);
  });
});
