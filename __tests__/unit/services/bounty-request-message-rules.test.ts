/**
 * bountyRequestService.create and the offer-message rules (#1078): a message
 * the server would refuse is refused before the insert with the same words,
 * and the server's own refusal (an older build, a direct client) is mapped
 * to those words too. The message is never rewritten.
 */
const mockInsert = jest.fn();
jest.mock('lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    from: () => ({ insert: (row: unknown) => mockInsert(row) }),
    auth: { getSession: async () => ({ data: { session: null } }) },
  },
}));
jest.mock('lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('lib/services/role-inference-service', () => ({ inferRoleFromFirstAction: jest.fn(async () => {}) }));
jest.mock('lib/services/monitoring', () => ({ reportError: jest.fn() }));

import { bountyRequestService } from '../../../lib/services/bounty-request-service';
import { APPLICATION_MESSAGE_INVALID_CODE } from '../../../lib/utils/application-message-rules';

const base = { bounty_id: 'b1', hunter_id: 'h1', poster_id: 'p1', status: 'pending' } as const;

beforeEach(() => mockInsert.mockReset());

it('refuses contact details before inserting, with the specific reason', async () => {
  const res = await bountyRequestService.create({ ...base, message: 'email me: john@gmail.com' } as never);
  expect(res).toEqual({
    success: false,
    error: 'Remove the email address from your message. You can share contact details once the poster chooses you.',
    code: APPLICATION_MESSAGE_INVALID_CODE,
  });
  expect(mockInsert).not.toHaveBeenCalled();
});

it('refuses more than 1,000 characters before inserting', async () => {
  const res = await bountyRequestService.create({ ...base, message: 'a'.repeat(1001) } as never);
  expect(res).toMatchObject({ success: false, code: APPLICATION_MESSAGE_INVALID_CODE });
  expect(mockInsert).not.toHaveBeenCalled();
});

it("maps the server trigger's refusal to the same words", async () => {
  mockInsert.mockReturnValue({
    select: () => ({
      single: async () => ({
        data: null,
        error: { code: '23514', message: 'application_message_contact_info', details: 'link', hint: 'Remove…' },
      }),
    }),
  });
  const res = await bountyRequestService.create({ ...base, message: 'A message this build thinks is fine' } as never);
  expect(res).toEqual({
    success: false,
    error: 'Remove the website link from your message. You can share contact details once the poster chooses you.',
    code: APPLICATION_MESSAGE_INVALID_CODE,
  });
});

it('sends a clean message unchanged', async () => {
  const row = { id: 'r1', ...base, message: 'I can match the $218 quote with my 14-foot trailer.' };
  mockInsert.mockReturnValue({ select: () => ({ single: async () => ({ data: row, error: null }) }) });
  const res = await bountyRequestService.create({ ...base, message: row.message } as never);
  expect(res).toEqual({ success: true, request: row });
  expect(mockInsert).toHaveBeenCalledWith(expect.objectContaining({ message: row.message }));
});
