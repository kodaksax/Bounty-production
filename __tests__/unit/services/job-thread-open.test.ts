/**
 * The job-keyed open: with a job id it calls rpc_create_conversation (which
 * returns that job's thread via fn_bounty_thread_id) and never the pair-keyed
 * rpc_get_or_create_dm_conversation. Without one it is a person-to-person
 * conversation.
 */
const mockRpc = jest.fn();
const mockSingle = jest.fn();

jest.mock('../../../lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    rpc: (...a: unknown[]) => mockRpc(...a),
    auth: { getUser: async () => ({ data: { user: { id: 'ray' } } }) },
    from: (table: string) => {
      if (table === 'conversations') {
        return {
          select: () => ({
            eq: () => ({ single: () => mockSingle() }),
            in: () => ({ order: async () => ({ data: [], error: null }) }),
          }),
        };
      }
      return {
        select: () => ({
          in: async () => ({ data: [], error: null }),
          eq: () => ({ is: async () => ({ data: [], error: null }) }),
        }),
      };
    },
  },
}));
jest.mock('../../../lib/services/monitoring', () => ({ logClientError: jest.fn(), logClientInfo: jest.fn() }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const supabaseMessaging = require('../../../lib/services/supabase-messaging');

const TAP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

beforeEach(() => {
  mockRpc.mockReset();
  mockSingle.mockReset().mockResolvedValue({
    data: { id: 'tap-thread', bounty_id: TAP, is_group: false, updated_at: null },
    error: null,
  });
});

it('with a job: rpc_create_conversation for that job, never the pair-keyed RPC', async () => {
  mockRpc.mockResolvedValue({ data: 'tap-thread', error: null });
  const conv = await supabaseMessaging.getOrCreateJobThread('ray', 'lee', TAP);
  expect(mockRpc).toHaveBeenCalledTimes(1);
  expect(mockRpc).toHaveBeenCalledWith('rpc_create_conversation', {
    p_bounty_id: TAP,
    p_name: '',
    p_participant_ids: ['ray', 'lee'],
  });
  expect(conv).toEqual(expect.objectContaining({ id: 'tap-thread', bountyId: TAP, participantIds: ['ray', 'lee'] }));
});

it('a malformed job id is no job: the person-to-person conversation', async () => {
  mockRpc.mockResolvedValue({ data: 'dm-1', error: null });
  await supabaseMessaging.getOrCreateJobThread('ray', 'lee', 'undefined').catch(() => undefined);
  expect(mockRpc.mock.calls[0][0]).toBe('rpc_get_or_create_dm_conversation');
  expect(mockRpc.mock.calls[0][1]).toEqual(expect.objectContaining({ p_bounty_id: null }));
});
