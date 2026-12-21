/**
 * Everything a screen needs to offer a call to the other person on a job:
 *
 *   const call = useCallLauncher({ bountyId, otherUserId, otherName, onMessage });
 *   {call.canShow ? <CallButton variant="icon" otherName={...} onPress={() => call.open('thread_header')} /> : null}
 *   {call.element}
 *
 * canShow is false when the PostHog flag is off, on the website, while the
 * server's answer is loading, and for reasons nobody can act on (no calls
 * before hiring or before the job's money is held, after the job closed, not
 * the two people on the job). For reasons someone can act on (verify your
 * phone, quiet hours, a report is open)
 * the button shows, and a tap explains.
 */
import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { HIDDEN_CALL_REASONS } from '../../lib/calls/call-copy';
import { useCallsEnabled } from '../../lib/calls/calls-flag';
import { trackCallButtonShown, trackCallButtonTapped, type CallJobContext } from '../../lib/calls/call-analytics';
import type { CallEntryPoint } from '../../lib/services/call-service';
import { useCallAvailability } from '../../hooks/useCallAvailability';
import { ReportModal } from '../ReportModal';
import { CallSheet } from './call-sheet';

export interface CallLauncher {
  canShow: boolean;
  open: (entryPoint: CallEntryPoint) => void;
  /** The sheet and the report form; render once, anywhere in the screen. */
  element: React.ReactNode;
}

export function useCallLauncher({
  bountyId,
  otherUserId,
  otherName,
  jobTitle,
  refreshKey,
  surface = 'job_page',
  jobStatus,
  hiredAt,
  onMessage,
}: {
  bountyId: string | null | undefined;
  otherUserId: string | null | undefined;
  otherName: string;
  /** Shown in the sheet so both people know which job the call is about. */
  jobTitle?: string | null;
  /** callRefreshKey(bounty, hasDispute): asks the server again when the job changes. */
  refreshKey?: string;
  /** Where this button sits, and where the job is: for usage analytics only. */
  surface?: CallEntryPoint;
  jobStatus?: string | null;
  hiredAt?: string | null;
  onMessage?: () => void;
}): CallLauncher {
  const enabled = useCallsEnabled();
  const ids = enabled && bountyId && otherUserId ? { bountyId: String(bountyId), otherUserId: String(otherUserId) } : null;
  const { availability, refresh } = useCallAvailability(ids?.bountyId ?? null, ids?.otherUserId ?? null, refreshKey);
  const [sheet, setSheet] = useState<{ visible: boolean; entryPoint: CallEntryPoint }>({ visible: false, entryPoint: 'thread_header' });
  const [reporting, setReporting] = useState(false);

  const canShow = !!ids && !!availability && !(availability.reason && HIDDEN_CALL_REASONS.has(availability.reason));

  const idBounty = ids?.bountyId ?? '';
  const callerRole = availability?.callerRole ?? null;
  const reason = availability?.reason ?? null;
  const job = useMemo<CallJobContext>(
    () => ({ bountyId: idBounty, callerRole, jobStatus: jobStatus ?? null, hiredAt: hiredAt ?? null }),
    [idBounty, callerRole, jobStatus, hiredAt]
  );
  useEffect(() => {
    if (canShow) trackCallButtonShown(job, surface, reason);
  }, [canShow, job, surface, reason]);

  const open = useCallback(
    (entryPoint: CallEntryPoint) => {
      trackCallButtonTapped(job, entryPoint, reason);
      setSheet({ visible: true, entryPoint });
    },
    [job, reason]
  );
  const close = useCallback(() => {
    setSheet((s) => ({ ...s, visible: false }));
    void refresh();
  }, [refresh]);

  const element = ids ? (
    <>
      <CallSheet
        visible={sheet.visible}
        onClose={close}
        bountyId={ids.bountyId}
        otherUserId={ids.otherUserId}
        otherName={otherName}
        jobTitle={jobTitle}
        entryPoint={sheet.entryPoint}
        job={job}
        onMessage={
          onMessage
            ? () => {
                close();
                onMessage();
              }
            : undefined
        }
        onReport={() => {
          close();
          // After the sheet's close animation: one modal at a time.
          setTimeout(() => setReporting(true), 350);
        }}
        onSettled={() => void refresh()}
      />
      <ReportModal visible={reporting} onClose={() => setReporting(false)} contentType="profile" contentId={ids.otherUserId} contentTitle={otherName} />
    </>
  ) : null;

  return { canShow, open, element };
}
