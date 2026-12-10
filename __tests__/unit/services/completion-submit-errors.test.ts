/**
 * completionService.submitCompletion error handling:
 *  - HUN-04: proof that only exists on this device is never sent.
 *  - HUN-09: a double submit the server refuses as already pending is the
 *    outcome the helper asked for; other refusals keep their code and reason.
 */
import { completionService, type ProofItem } from '../../../lib/services/completion-service';
import { describeSubmissionRefusal, PROOF_NOT_UPLOADED } from '../../../lib/utils/work-submission';

jest.mock('../../../lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: { from: jest.fn(), removeChannel: jest.fn(), channel: jest.fn() },
}));
jest.mock('../../../lib/config/api', () => ({
  API_BASE_URL: 'https://api.example.com',
  getApiBaseUrl: jest.fn(() => 'https://api.example.com'),
  getFinancialApiUrl: jest.fn(() => 'https://api.example.com'),
  FINANCIAL_API_BASE_URL: 'https://api.example.com',
}));
jest.mock('../../../lib/utils/error-logger', () => ({
  logger: { error: jest.fn(), warning: jest.fn(), info: jest.fn() },
}));
jest.mock('../../../lib/utils/data-utils', () => ({ getCurrentUserId: jest.fn(() => 'hunter-1') }));
jest.mock('../../../lib/services/bounty-service', () => ({ bountyService: { update: jest.fn() } }));
jest.mock('../../../lib/services/message-service', () => ({ messageService: {} }));
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));

const { supabase } = jest.requireMock('../../../lib/supabase') as { supabase: { from: jest.Mock } };

const proof: ProofItem = { id: 'p1', type: 'image', name: 'done.jpg', url: 'https://cdn.example.com/p1.jpg' };
const submission = { bounty_id: 'b1', hunter_id: 'hunter-1', message: 'All done', proof_items: [proof] };

/** completion_submissions: each pending read answers from `pendingReads` in turn; the insert answers `insertResult`. */
function mockTable(pendingReads: Array<{ data: unknown; error: unknown }>, insertResult: { data: unknown; error: unknown }) {
  const reads = [...pendingReads];
  const insert = jest.fn(() => ({ select: () => ({ single: jest.fn().mockResolvedValue(insertResult) }) }));
  supabase.from.mockImplementation(() => ({
    select: () => ({
      eq: () => ({
        eq: () => ({
          eq: () => ({
            order: () => ({
              limit: () => ({ maybeSingle: jest.fn().mockResolvedValue(reads.shift() ?? { data: null, error: null }) }),
            }),
          }),
        }),
      }),
    }),
    insert,
  }));
  return { insert };
}

beforeEach(() => {
  supabase.from.mockReset();
});

describe('submitCompletion proof guard (HUN-04)', () => {
  it('refuses proof whose address is an on-device cache key, before any write', async () => {
    const local = { ...proof, url: 'attachment-cache-bounties/b1/proofs/done.jpg' };
    await expect(completionService.submitCompletion({ ...submission, proof_items: [local] })).rejects.toMatchObject({
      code: PROOF_NOT_UPLOADED,
    });
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it('accepts the upload hook shape (remoteUri) when it is an http(s) URL', async () => {
    const hookShape = { id: 'p2', type: 'image', name: 'b.jpg', remoteUri: 'https://cdn.example.com/b.jpg' } as unknown as ProofItem;
    const row = { id: 's1', ...submission, status: 'pending', proof_items: JSON.stringify([hookShape]) };
    mockTable([{ data: null, error: null }], { data: row, error: null });
    await expect(completionService.submitCompletion({ ...submission, proof_items: [hookShape] })).resolves.toMatchObject({ id: 's1' });
  });
});

describe('submitCompletion server refusals (HUN-09)', () => {
  it('a double submit refused as already pending returns the pending submission', async () => {
    const pending = { id: 's-existing', ...submission, status: 'pending', proof_items: JSON.stringify([proof]) };
    const { insert } = mockTable(
      [
        { data: null, error: null }, // pre-check: the other tap's insert hadn't landed yet
        { data: pending, error: null }, // re-read after the refusal
      ],
      { data: null, error: { code: '23505', message: 'submission_already_pending' } }
    );
    const result = await completionService.submitCompletion(submission);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ id: 's-existing', status: 'pending' });
    expect(result?.proof_items).toEqual([proof]);
  });

  it('still reports success when the re-read after "already pending" fails', async () => {
    mockTable(
      [{ data: null, error: null }, { data: null, error: { message: 'Network request failed' } }],
      { data: null, error: { code: '23505', message: 'submission_already_pending' } }
    );
    await expect(completionService.submitCompletion(submission)).resolves.toMatchObject({ status: 'pending', bounty_id: 'b1' });
  });

  it('a cancelled job keeps its code and reason for the screen', async () => {
    mockTable([{ data: null, error: null }], {
      data: null,
      error: { code: '42501', message: 'submission_requires_in_progress_bounty: cancelled' },
    });
    const err = await completionService.submitCompletion(submission).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('42501');
    expect(describeSubmissionRefusal(err)?.title).toBe('This job was cancelled');
  });

  it('a failed pre-check read keeps its message instead of "Unknown error"', async () => {
    mockTable([{ data: null, error: { message: 'TypeError: Network request failed', code: '' } }], { data: null, error: null });
    await expect(completionService.submitCompletion(submission)).rejects.toThrow('Network request failed');
  });

  it('stores the proof list as JSON, not as a string of JSON (OPS-03)', async () => {
    const { insert } = mockTable(
      [{ data: null, error: null }],
      { data: { id: 's3', ...submission, status: 'pending' }, error: null }
    );
    await completionService.submitCompletion(submission);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ proof_items: [proof] }));
  });

  it('a successful insert whose proof list comes back as an array is still a success', async () => {
    const row = { id: 's2', ...submission, status: 'pending', proof_items: [proof] };
    mockTable([{ data: null, error: null }], { data: row, error: null });
    await expect(completionService.submitCompletion(submission)).resolves.toMatchObject({ id: 's2', proof_items: [proof] });
  });
});
