/**
 * The job's story from the server's event log (lib/services/job-story-service).
 *
 *   loading  the read for this job hasn't come back yet
 *   ready    `rows` is what the server returned (possibly empty)
 *   failed   the read failed and nothing good came before it: the caller
 *            falls back to the job's own timestamps
 *
 * A failed refresh keeps the last good rows (status stays 'ready'), so a
 * dropped connection never swaps a full story for a thinner one.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchJobStory, type JobStoryRow, type JobStoryStatus } from '../lib/services/job-story-service';

export type { JobStoryStatus };

export interface JobStoryState {
  rows: JobStoryRow[];
  status: JobStoryStatus;
  reload: () => void;
}

/**
 * `stageKey`: anything that changes when the job moves on (its status, the
 * work's status). A new key reads again, keeping the current story meanwhile.
 */
export function useJobStory(bountyId: string | null | undefined, enabled = true, stageKey?: string | null): JobStoryState {
  const id = enabled && bountyId ? String(bountyId) : null;
  const [state, setState] = useState<{ for: string | null; rows: JobStoryRow[]; status: JobStoryStatus }>({
    for: null,
    rows: [],
    status: 'idle',
  });
  const [tick, setTick] = useState(0);
  const goodFor = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    if (!id) {
      goodFor.current = null;
      setState({ for: null, rows: [], status: 'idle' });
      return;
    }
    if (goodFor.current !== id) setState({ for: id, rows: [], status: 'loading' });
    fetchJobStory(id)
      .then((rows) => {
        if (!active) return;
        goodFor.current = id;
        setState({ for: id, rows, status: 'ready' });
      })
      .catch(() => {
        if (!active) return;
        if (goodFor.current === id) return; // keep the last good story
        setState({ for: id, rows: [], status: 'failed' });
      });
    return () => {
      active = false;
    };
  }, [id, tick, stageKey]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  // A different job than the one in state is still loading.
  if (!id) return { rows: [], status: 'idle', reload };
  if (state.for !== id) return { rows: [], status: 'loading', reload };
  return { rows: state.rows, status: state.status, reload };
}
