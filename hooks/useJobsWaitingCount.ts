import { useEffect, useRef, useState } from 'react';
import { countJobsWaitingOn } from '../lib/my-jobs/jobs-waiting';
import { useForegroundRefresh } from './useForegroundRefresh';

/**
 * Jobs waiting on this person, for the My jobs badge (lib/my-jobs/jobs-waiting.ts).
 *
 * Read again when `revision` changes and when the app returns to the
 * foreground. Everything that makes a job wait on someone also sends them a
 * notification, so the shell passes the unread notification count and no new
 * live channel is needed. A failed read keeps the last answer.
 */
export function useJobsWaitingCount(userId: string | undefined, revision: string | number): number {
  const [count, setCount] = useState(0);
  const [resumed, setResumed] = useState(0);
  const shownFor = useRef<string | undefined>(undefined);
  useForegroundRefresh(() => setResumed((n) => n + 1));

  useEffect(() => {
    if (shownFor.current !== userId) {
      shownFor.current = userId;
      setCount(0);
    }
    if (!userId) return;
    let current = true;
    countJobsWaitingOn(userId)
      .then((next) => {
        if (current) setCount(next);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [userId, revision, resumed]);

  return count;
}
