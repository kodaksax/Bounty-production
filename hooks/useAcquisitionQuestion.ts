/**
 * One asking of "How did you hear about Bounty?" on one surface: decides
 * whether to ask, records that it was shown, and handles the answer or skip.
 * Used by the onboarding step (app/onboarding/heard-about.tsx) and the
 * post-publish confirmation (app/screens/CreateBounty/index.tsx).
 *
 * answer() and skip() return straight away. The save runs behind them and its
 * result changes nothing on screen.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  recordAcquisitionSurface,
  saveAcquisitionSelfReport,
  shouldAskAcquisition,
  type AcquisitionSource,
  type AcquisitionSurface,
} from '../lib/onboarding/acquisition-question';
import { analyticsService } from '../lib/services/analytics-service';

/**
 * checking: not decided yet. ask: on screen. answered / skipped: done here.
 * not_needed: this surface was already used, or there is nothing to ask.
 */
export type AcquisitionQuestionStatus = 'checking' | 'ask' | 'answered' | 'skipped' | 'not_needed';

export interface AcquisitionQuestionState {
  status: AcquisitionQuestionStatus;
  answer: (source: AcquisitionSource) => void;
  skip: () => void;
}

export function useAcquisitionQuestion({
  surface,
  userId,
  enabled = true,
}: {
  surface: AcquisitionSurface;
  userId: string | null | undefined;
  /** False until the surface is really in front of the user. */
  enabled?: boolean;
}): AcquisitionQuestionState {
  const [status, setStatus] = useState<AcquisitionQuestionStatus>('checking');
  const shownRef = useRef(false);
  const finishedRef = useRef(false);

  const markShown = useCallback(
    (id: string) => {
      if (shownRef.current) return;
      shownRef.current = true;
      void recordAcquisitionSurface(id, surface, 'shown');
      void analyticsService.trackEvent('acquisition_question_shown', { surface });
    },
    [surface]
  );

  useEffect(() => {
    // Once shown, stay decided: asking again would find the surface used and
    // pull the question away while it is being read.
    if (!enabled || !userId || shownRef.current) return;
    let cancelled = false;
    void shouldAskAcquisition(userId, surface).then(ask => {
      if (cancelled || finishedRef.current || shownRef.current) return;
      if (ask) markShown(userId);
      setStatus(ask ? 'ask' : 'not_needed');
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, userId, surface, markShown]);

  const answer = useCallback(
    (source: AcquisitionSource) => {
      if (finishedRef.current || !userId) return;
      finishedRef.current = true;
      markShown(userId);
      void analyticsService.trackEvent('acquisition_question_answered', { surface, source });
      void recordAcquisitionSurface(userId, surface, 'answered');
      void saveAcquisitionSelfReport({ userId, source, surface });
      setStatus('answered');
    },
    [userId, surface, markShown]
  );

  const skip = useCallback(() => {
    if (finishedRef.current || !userId) return;
    finishedRef.current = true;
    markShown(userId);
    void analyticsService.trackEvent('acquisition_question_skipped', { surface });
    void recordAcquisitionSurface(userId, surface, 'skipped');
    setStatus('skipped');
  }, [userId, surface, markShown]);

  return { status, answer, skip };
}
