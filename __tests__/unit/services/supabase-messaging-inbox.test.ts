/**
 * Inbox loading (fetchConversations).
 *
 * Last message + unread count come from one get_conversation_summaries RPC.
 * The pre-migration path issued two requests per conversation, so an inbox
 * of 40 conversations cost ~84 requests -- each paying the messages RLS
 * check -- and it ran on every realtime change. It is kept as a fallback for
 * environments where the migration is not applied yet.
 */

jest.mock('../../../lib/supabase', () => ({
  supabase: {
    rpc: jest.fn(),
    from: jest.fn(),
    auth: { getUser: jest.fn() },
  },
}));

jest.mock('../../../lib/services/monitoring', () => ({
  logClientError: jest.fn(),
  logClientInfo: jest.fn(),
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn().mockResolvedValue(null),
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
}));

import { fetchConversations } from '../../../lib/services/supabase-messaging';
import { hiredPhaseFromThread } from '../../../lib/my-jobs/build-my-jobs';
import { supabase } from '../../../lib/supabase';

const ME = 'aaaaaaaa-0000-4000-8000-000000000001';
const THEM = 'bbbbbbbb-0000-4000-8000-000000000002';
const CONV_A = '11111111-1111-4111-8111-111111111111';
const CONV_B = '22222222-2222-4222-8222-222222222222';

/** Resolves any awaited chain to `rows`, and records which table was hit. */
function chain(rows: any, extra: Record<string, any> = {}) {
  const c: any = { ...extra };
  for (const m of ['select', 'eq', 'is', 'in', 'order', 'gt', 'neq', 'limit']) {
    c[m] = jest.fn().mockReturnValue(c);
  }
  c.maybeSingle = jest.fn().mockResolvedValue({ data: rows, error: null });
  c.then = (resolve: any, reject: any) =>
    Promise.resolve({ data: rows, error: null, count: extra.count ?? null }).then(resolve, reject);
  return c;
}

function mockTables(overrides: Record<string, () => any>) {
  (supabase.from as jest.Mock).mockImplementation((table: string) => {
    const make = overrides[table];
    if (!make) throw new Error(`unexpected table ${table}`);
    return make();
  });
}

const baseTables = () => ({
  conversation_participants: (() => {
    let call = 0;
    return () => {
      call += 1;
      // 1st: my participations; 2nd: all participants of those conversations.
      return call === 1
        ? chain([
            { conversation_id: CONV_A, last_read_at: '2026-01-01T00:00:00Z' },
            { conversation_id: CONV_B, last_read_at: null },
          ])
        : chain([
            { conversation_id: CONV_A, user_id: ME },
            { conversation_id: CONV_A, user_id: THEM },
            { conversation_id: CONV_B, user_id: ME },
            { conversation_id: CONV_B, user_id: THEM },
          ]);
    };
  })(),
  conversations: () =>
    chain([
      { id: CONV_A, is_group: false, bounty_id: null, created_at: 'x', updated_at: '2026-02-01T00:00:00Z' },
      { id: CONV_B, is_group: false, bounty_id: null, created_at: 'x', updated_at: '2026-01-01T00:00:00Z' },
    ]),
  public_profiles: () => chain([{ id: THEM, username: 'them', display_name: null, avatar: null }]),
});

describe('fetchConversations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('which job each one is about (#1201)', () => {
    const JOB = '33333333-3333-4333-8333-333333333333';
    const withJob = () => ({
      ...baseTables(),
      conversations: () =>
        chain([
          { id: CONV_A, is_group: false, bounty_id: JOB, created_at: 'x', updated_at: '2026-02-01T00:00:00Z' },
          { id: CONV_B, is_group: false, bounty_id: null, created_at: 'x', updated_at: '2026-01-01T00:00:00Z' },
        ]),
    });
    beforeEach(() => {
      (supabase.rpc as jest.Mock).mockResolvedValue({ data: [], error: null });
    });

    it('reads every title at once', async () => {
      const jobs = chain([{ id: JOB, title: ' Fix the garden fence ' }]);
      mockTables({ ...withJob(), bounties: () => jobs });
      const result = await fetchConversations(ME);
      expect(result.map((c) => c.jobTitle)).toEqual(['Fix the garden fence', null]);
      expect(jobs.in.mock.calls).toEqual([['id', [JOB]]]);
    });

    it('still lists the conversations when titles cannot be read', async () => {
      mockTables({
        ...withJob(),
        bounties: () => {
          throw new Error('offline');
        },
      });
      const result = await fetchConversations(ME, { throwOnError: true });
      expect(result.map((c) => c.jobTitle)).toEqual([null, null]);
    });

    it('asks for nothing when no conversation is about a job', async () => {
      // baseTables has no bounties table, so any read of it would throw.
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockTables(baseTables());
      await fetchConversations(ME);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  it('gets last message and unread counts from one RPC', async () => {
    (supabase.rpc as jest.Mock).mockResolvedValue({
      data: [
        {
          conversation_id: CONV_A,
          last_read_at: '2026-01-01T00:00:00Z',
          last_message_text: 'see you then',
          last_message_media_url: null,
          last_message_at: '2026-02-01T00:00:00Z',
          unread_count: 3,
        },
        {
          conversation_id: CONV_B,
          last_read_at: null,
          last_message_text: '',
          last_message_media_url: 'https://cdn.example.com/a.jpg',
          last_message_at: '2026-01-01T00:00:00Z',
          unread_count: 0,
        },
      ],
      error: null,
    });
    mockTables({
      ...baseTables(),
      messages: () => {
        throw new Error('messages must not be queried per conversation');
      },
    });

    const result = await fetchConversations(ME);

    expect(supabase.rpc).toHaveBeenCalledTimes(1);
    expect(supabase.rpc).toHaveBeenCalledWith('get_conversation_summaries');
    expect(result.map(c => [c.id, c.name, c.lastMessage, c.unread])).toEqual([
      [CONV_A, 'them', 'see you then', 3],
      [CONV_B, 'them', '📷 Photo', 0],
    ]);
  });

  it('falls back to per-conversation queries when the RPC is unavailable', async () => {
    (supabase.rpc as jest.Mock).mockResolvedValue({
      data: null,
      error: {
        code: 'PGRST202',
        message: 'Could not find the function public.get_conversation_summaries()',
      },
    });
    const messagesChain = jest.fn(() =>
      chain({ conversation_id: CONV_A, text: 'fallback', created_at: 'x', media_url: null }, { count: 2 })
    );
    mockTables({ ...baseTables(), messages: messagesChain });

    const result = await fetchConversations(ME);

    // 2 last-message lookups + 1 unread count (CONV_B has no last_read_at).
    expect(messagesChain).toHaveBeenCalledTimes(3);
    expect(result.find(c => c.id === CONV_A)?.lastMessage).toBe('fallback');
    expect(result.find(c => c.id === CONV_A)?.unread).toBe(2);
  });

  it('carries when each side last sent a message themselves, when the function returns it (E2E-04)', async () => {
    (supabase.rpc as jest.Mock).mockResolvedValue({
      data: [
        {
          conversation_id: CONV_A,
          last_read_at: null,
          last_message_text: 'Applied to this bounty.',
          last_message_media_url: null,
          last_message_at: '2026-01-02T00:00:00Z',
          unread_count: 0,
          my_last_message_at: '2026-01-01T09:00:00Z',
          other_last_message_at: null,
        },
        // An older function version: no person-message columns at all.
        {
          conversation_id: CONV_B,
          last_read_at: null,
          last_message_text: 'hi',
          last_message_media_url: null,
          last_message_at: '2026-01-01T00:00:00Z',
          unread_count: 0,
        },
      ],
      error: null,
    });
    mockTables({ ...baseTables(), messages: () => { throw new Error('not on the RPC path'); } });

    const result = await fetchConversations(ME);
    const a = result.find(c => c.id === CONV_A)!;
    const b = result.find(c => c.id === CONV_B)!;
    expect([a.myLastMessageAt, a.otherLastMessageAt]).toEqual(['2026-01-01T09:00:00Z', null]);
    // Unknown, not "never": My Jobs then calls nobody quiet.
    expect('myLastMessageAt' in b).toBe(false);
    expect('otherLastMessageAt' in b).toBe(false);
  });

  it('production still on the old function (six columns): no error, and My Jobs calls nobody quiet', async () => {
    (supabase.rpc as jest.Mock).mockResolvedValue({
      data: [
        {
          conversation_id: CONV_A,
          last_read_at: null,
          last_message_text: 'Applied to this bounty.',
          last_message_media_url: null,
          last_message_at: '2026-01-01T00:00:00Z',
          unread_count: 0,
        },
      ],
      error: null,
    });
    mockTables({ ...baseTables(), messages: () => { throw new Error('not on the RPC path'); } });

    const result = await fetchConversations(ME);
    const a = result.find(c => c.id === CONV_A)!;
    expect(a.lastMessage).toBe('Applied to this bounty.');
    // Hired ten days ago with no word: silent, if the values were known. They aren't.
    expect(hiredPhaseFromThread([a], 'other', '2026-01-01T00:00:00Z', new Date('2026-01-11T00:00:00Z'))).toBeNull();
    expect(hiredPhaseFromThread([a], 'me', '2026-01-01T00:00:00Z', new Date('2026-01-11T00:00:00Z'))).toBeNull();
  });

  it('the fallback path leaves them unknown and does not rebuild them', async () => {
    (supabase.rpc as jest.Mock).mockResolvedValue({
      data: null,
      error: { code: 'PGRST202', message: 'Could not find the function public.get_conversation_summaries()' },
    });
    const messagesChain = jest.fn(() =>
      chain({ conversation_id: CONV_A, text: 'fallback', created_at: 'x', media_url: null }, { count: 2 })
    );
    mockTables({ ...baseTables(), messages: messagesChain });

    const result = await fetchConversations(ME);
    for (const c of result) {
      expect(c.myLastMessageAt).toBeUndefined();
      expect(c.otherLastMessageAt).toBeUndefined();
    }
    // Same queries as before: nothing extra to work them out.
    expect(messagesChain).toHaveBeenCalledTimes(3);
  });

  it('does not fall back on unexpected RPC errors', async () => {
    (supabase.rpc as jest.Mock).mockResolvedValue({
      data: null,
      error: { code: '42501', message: 'permission denied for function get_conversation_summaries' },
    });
    const messagesChain = jest.fn(() =>
      chain({ conversation_id: CONV_A, text: 'fallback', created_at: 'x', media_url: null }, { count: 2 })
    );
    mockTables({ ...baseTables(), messages: messagesChain });

    const result = await fetchConversations(ME);

    expect(messagesChain).not.toHaveBeenCalled();
    expect(result).toEqual([]);
  });
});
