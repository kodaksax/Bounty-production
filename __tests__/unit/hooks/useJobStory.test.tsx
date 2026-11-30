import { act, renderHook, waitFor } from '@testing-library/react-native';
import { useJobStory } from '../../../hooks/useJobStory';
import { parseJobStoryRows } from '../../../lib/services/job-story-service';

// jest.mock is hoisted above the imports.

const mockRpc = jest.fn();
jest.mock('lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: { rpc: (...args: unknown[]) => mockRpc(...args) },
}));

const JOB = 'job-1';
const ROW = { seq: 1, kind: 'posted', occurred_at: '2026-11-25T08:57:42.58358+00:00', actor: 'you', amount: null, revision: null, is_estimate: false };

beforeEach(() => mockRpc.mockReset());

describe('parseJobStoryRows', () => {
  it('keeps the server order (seq), drops kinds it does not know, and reads amounts', () => {
    const rows = parseJobStoryRows([
      { ...ROW, seq: 3, kind: 'paid', amount: '23.75', actor: 'you' },
      { ...ROW, seq: 1 },
      { ...ROW, seq: 2, kind: 'something_new' },
      { ...ROW, seq: 4, kind: 'approved', actor: 'admin' },
    ]);
    expect(rows.map((r) => r.kind)).toEqual(['posted', 'paid', 'approved']);
    expect(rows[1].amount).toBe(23.75);
    expect(rows[2].actor).toBeNull();
  });

  it('refuses a response that is not a list', () => {
    expect(() => parseJobStoryRows({ kind: 'posted' })).toThrow();
  });
});

describe('useJobStory', () => {
  it('is loading until the read is back, then ready with the rows', async () => {
    let resolve!: (v: unknown) => void;
    mockRpc.mockReturnValue(new Promise((r) => (resolve = r)));
    const { result } = renderHook(() => useJobStory(JOB));
    expect(result.current.status).toBe('loading');
    expect(mockRpc).toHaveBeenCalledWith('get_job_story', { p_bounty_id: JOB });
    await act(async () => resolve({ data: [ROW], error: null }));
    expect(result.current.status).toBe('ready');
    expect(result.current.rows).toHaveLength(1);
  });

  it('a failed read (e.g. the function missing) is "failed", so the page falls back', async () => {
    mockRpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } });
    const { result } = renderHook(() => useJobStory(JOB));
    await waitFor(() => expect(result.current.status).toBe('failed'));
    expect(result.current.rows).toEqual([]);
  });

  it('a failed refresh keeps the last good story', async () => {
    mockRpc.mockResolvedValueOnce({ data: [ROW], error: null });
    const { result } = renderHook(() => useJobStory(JOB));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    mockRpc.mockRejectedValueOnce(new Error('offline'));
    await act(async () => result.current.reload());
    await waitFor(() => expect(mockRpc).toHaveBeenCalledTimes(2));
    expect(result.current.status).toBe('ready');
    expect(result.current.rows).toHaveLength(1);
  });

  it('reads again when the stage moves on', async () => {
    mockRpc.mockResolvedValue({ data: [ROW], error: null });
    const { result, rerender } = renderHook(({ key }: { key: string }) => useJobStory(JOB, true, key), { initialProps: { key: 'in_progress:' } });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    rerender({ key: 'in_progress:pending' });
    await waitFor(() => expect(mockRpc).toHaveBeenCalledTimes(2));
    expect(result.current.status).toBe('ready');
  });

  it('disabled: no read at all', () => {
    const { result } = renderHook(() => useJobStory(JOB, false));
    expect(result.current.status).toBe('idle');
    expect(mockRpc).not.toHaveBeenCalled();
  });
});
