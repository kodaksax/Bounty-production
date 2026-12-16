/**
 * Jobs that wait on you, for the My jobs badge (#1173). It counted messages
 * and new applicants, so work sent for checking showed nothing at all.
 */
import { countJobsWaitingOn, jobWaitsOn } from '../../../lib/my-jobs/jobs-waiting';
import { myJobsTabLabel } from '../../../components/ui/bottom-nav';

const mockJobs = jest.fn();
const mockFilters: unknown[][] = [];
jest.mock('../../../lib/supabase', () => ({
  supabase: {
    from: (table: string) => {
      const chain: any = {
        select: () => chain,
        in: (...a: unknown[]) => (mockFilters.push([table, 'in', ...a]), chain),
        or: (...a: unknown[]) => (mockFilters.push([table, 'or', ...a]), Promise.resolve(mockJobs())),
      };
      return chain;
    },
  },
}));
const mockWork = jest.fn();
jest.mock('../../../lib/services/completion-service', () => ({
  completionService: { getLatestSubmissionsForBounties: (...a: unknown[]) => mockWork(...a) },
}));
const mockCancels = jest.fn();
jest.mock('../../../lib/services/cancellation-service', () => ({
  cancellationService: { getPendingCancellationsForBounties: (...a: unknown[]) => mockCancels(...a) },
}));
const mockReports = jest.fn();
jest.mock('../../../lib/services/dispute-service', () => ({
  disputeService: { getOpenDisputeBountyIds: (...a: unknown[]) => mockReports(...a) },
}));

const ME = 'me';
const posted = { id: 'p', status: 'in_progress', poster_id: ME, accepted_by: 'ana' };
const doing = { id: 'd', status: 'in_progress', poster_id: 'lee', accepted_by: ME };

beforeEach(() => {
  jest.clearAllMocks();
  mockFilters.length = 0;
  mockJobs.mockReturnValue({ data: [], error: null });
  mockWork.mockResolvedValue(new Map());
  mockCancels.mockResolvedValue(new Map());
  mockReports.mockResolvedValue(new Set());
});

describe('jobWaitsOn', () => {
  const cases: [string, Parameters<typeof jobWaitsOn>[0], boolean][] = [
    ['work sent: the poster checks it', { job: posted, userId: ME, submissionStatus: 'pending' }, true],
    ['work sent: the helper waits', { job: doing, userId: ME, submissionStatus: 'pending' }, false],
    ['a change asked for: the helper makes it', { job: doing, userId: ME, submissionStatus: 'revision_requested' }, true],
    ['a change asked for: the poster waits', { job: posted, userId: ME, submissionStatus: 'revision_requested' }, false],
    ['nothing sent yet', { job: posted, userId: ME }, false],
    ['the helper asked to cancel: the poster answers', { job: { ...posted, status: 'cancellation_requested' }, userId: ME, cancellationFrom: 'hunter' }, true],
    ['...and the helper waits', { job: { ...doing, status: 'cancellation_requested' }, userId: ME, cancellationFrom: 'hunter' }, false],
    ['a request nobody can be found for', { job: { ...posted, status: 'cancellation_requested' }, userId: ME }, false],
    ['an open report pauses everything', { job: posted, userId: ME, submissionStatus: 'pending', reportOpen: true }, false],
    ['an older job that only has user_id', { job: { ...posted, poster_id: null, user_id: ME }, userId: ME, submissionStatus: 'pending' }, true],
    ['a finished job', { job: { ...posted, status: 'completed' }, userId: ME, submissionStatus: 'pending' }, false],
  ];
  it.each(cases)('%s', (_name, input, expected) => {
    expect(jobWaitsOn(input)).toBe(expected);
  });
});

describe('countJobsWaitingOn', () => {
  it('counts across both sides', async () => {
    const leaving = { id: 'c', status: 'cancellation_requested', poster_id: ME, accepted_by: 'ben' };
    mockJobs.mockReturnValue({ data: [posted, doing, leaving], error: null });
    mockWork.mockResolvedValue(new Map([['p', { status: 'pending' }], ['d', { status: 'pending' }]]));
    mockCancels.mockResolvedValue(new Map([['c', 'hunter']]));
    expect(await countJobsWaitingOn(ME)).toBe(2);
    expect(mockWork).toHaveBeenCalledWith(['p', 'd'], { throwOnError: true });
    expect(mockCancels).toHaveBeenCalledWith(['c']);
  });

  it('with nothing under way, reads only the jobs', async () => {
    expect(await countJobsWaitingOn(ME)).toBe(0);
    expect(mockFilters).toEqual([
      ['bounties', 'in', 'status', ['in_progress', 'cancellation_requested']],
      ['bounties', 'or', 'poster_id.eq.me,accepted_by.eq.me'],
    ]);
    expect(mockWork).not.toHaveBeenCalled();
    expect(mockReports).not.toHaveBeenCalled();
  });

  it('throws when it could not be read, so the badge keeps its last answer', async () => {
    mockJobs.mockReturnValue({ data: null, error: new Error('offline') });
    await expect(countJobsWaitingOn(ME)).rejects.toThrow('offline');
  });
});

it('the tab says what the badge counts', () => {
  expect(myJobsTabLabel(0, 0, 1)).toBe('My jobs, 1 job needs you');
  expect(myJobsTabLabel(3, 2, 2)).toBe('My jobs, 2 jobs need you, 2 new applicants, 3 unread messages');
  expect(myJobsTabLabel(0, 0)).toBe('My jobs');
});
