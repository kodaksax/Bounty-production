/**
 * A message send carries a client-chosen id, so retrying a send whose
 * response was lost can't store the message twice: the retry hits the
 * primary key and resolves to the row the first attempt created.
 */
const mockInsert = jest.fn();
const mockReadBack = jest.fn();

jest.mock('../../../lib/supabase', () => ({
  supabase: {
    from: jest.fn(() => ({
      insert: (fields: any) => ({
        select: () => ({ single: () => mockInsert(fields) }),
      }),
      select: () => ({
        eq: (_col: string, id: string) => ({ maybeSingle: () => mockReadBack(id) }),
      }),
    })),
  },
}));

jest.mock('../../../lib/services/monitoring', () => ({
  logClientError: jest.fn(),
  logClientInfo: jest.fn(),
}));

import { sendMessage } from '../../../lib/services/supabase-messaging';

const CONV = '11111111-2222-4333-8444-555555555555';
const MSG_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const storedRow = {
  id: MSG_ID,
  conversation_id: CONV,
  sender_id: 'user-1',
  text: 'hello',
  media_url: null,
  created_at: '2026-12-04T10:00:00Z',
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  (console.error as jest.Mock).mockRestore?.();
});

it('inserts with the id the caller chose', async () => {
  mockInsert.mockResolvedValue({ data: storedRow, error: null });

  const sent = await sendMessage(CONV, 'hello', 'user-1', null, null, { clientMessageId: MSG_ID });

  expect(mockInsert).toHaveBeenCalledWith(expect.objectContaining({ id: MSG_ID, text: 'hello' }));
  expect(sent.id).toBe(MSG_ID);
  expect(sent.status).toBe('sent');
});

it('chooses a UUID itself when the caller gives none', async () => {
  mockInsert.mockImplementation(async (fields: any) => ({ data: { ...storedRow, id: fields.id }, error: null }));

  await sendMessage(CONV, 'hello', 'user-1');

  expect(mockInsert.mock.calls[0][0].id).toMatch(UUID_RE);
});

it('a retry of a send that already landed returns the stored message instead of a duplicate', async () => {
  mockInsert.mockResolvedValue({
    data: null,
    error: { code: '23505', message: 'duplicate key value violates unique constraint "messages_pkey"' },
  });
  mockReadBack.mockResolvedValue({ data: storedRow, error: null });

  const sent = await sendMessage(CONV, 'hello', 'user-1', null, null, { clientMessageId: MSG_ID });

  expect(mockReadBack).toHaveBeenCalledWith(MSG_ID);
  expect(mockInsert).toHaveBeenCalledTimes(1);
  expect(sent.id).toBe(MSG_ID);
  expect(sent.text).toBe('hello');
});

it('still fails when the conflicting row is not this sender’s message', async () => {
  const conflict = { code: '23505', message: 'duplicate key value violates unique constraint "messages_pkey"' };
  mockInsert.mockResolvedValue({ data: null, error: conflict });
  mockReadBack.mockResolvedValue({ data: null, error: null });

  await expect(
    sendMessage(CONV, 'hello', 'user-1', null, null, { clientMessageId: MSG_ID })
  ).rejects.toEqual(conflict);
});

it('does not read back on other failures', async () => {
  const rls = { code: '42501', message: 'new row violates row-level security policy' };
  mockInsert.mockResolvedValue({ data: null, error: rls });

  await expect(
    sendMessage(CONV, 'hello', 'user-1', null, null, { clientMessageId: MSG_ID })
  ).rejects.toBeTruthy();
  expect(mockReadBack).not.toHaveBeenCalled();
});
