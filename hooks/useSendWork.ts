import { useCallback, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { completionService } from '../lib/services/completion-service';
import type { ProofItem } from '../lib/services/completion-types';
import { reportError } from '../lib/services/monitoring';
import { normalizeError } from '../lib/utils/app-error';
import { presentError } from '../lib/utils/present-error';
import {
  SEND_WORK_COPY,
  describeSubmissionRefusal,
  notUploadedProofCopy,
  proofItemsNotUploaded,
} from '../lib/utils/work-submission';
import { useSingleFlight } from './useSingleFlight';

export interface SendWorkOptions {
  bountyId: string | null | undefined;
  hunterId: string | null | undefined;
  /** The poster's first name, when known. */
  posterFirst: string | null | undefined;
  message: string;
  proofItems: ProofItem[];
  /** A photo is being picked or uploaded. */
  uploading: boolean;
  /** An open report pauses sending. */
  reportOpen: boolean;
  addPhoto: () => void;
  removePhotos: (items: ProofItem[]) => void;
  /** The server has the work, from this send or an earlier one. */
  onSent: () => void;
  /** Refused for a reason that sending again won't fix: read the job again. */
  onRefused?: () => void;
  /** They have read why it was refused. */
  afterRefused?: () => void;
  /** Opens the job as it stands now. */
  seeJob?: () => void;
  /** The form is in a Modal, which a toast would be drawn underneath. */
  inModal?: boolean;
  screen: string;
}

/**
 * Sending finished work to the poster: what has to be there first, the one
 * question worth asking (no photos?), the send, and what each answer means.
 * One version for the job page and the chat, which had drifted: the page asked
 * "Are you ready?" on every send and the chat didn't, and only one checked for
 * work already sent.
 *
 * Runs once however often it is tapped. A retry is safe: the server returns
 * work that is already waiting instead of adding a second copy.
 */
export function useSendWork(options: SendWorkOptions) {
  const [sending, setSending] = useState(false);
  const flight = useSingleFlight();
  const latest = useRef(options);
  latest.current = options;

  const perform = useCallback(
    () =>
      flight.run(async () => {
        const { bountyId, hunterId, message, proofItems, posterFirst, onSent, onRefused, afterRefused, seeJob, inModal, screen } = latest.current;
        if (!bountyId || !hunterId) return;
        const Poster = posterFirst ?? 'The poster';
        setSending(true);
        try {
          // Sent from another phone, or a reply that never arrived.
          const waiting = await completionService.getSubmission(bountyId).catch(() => null);
          if (waiting?.status === 'pending' && String(waiting.hunter_id) === String(hunterId)) {
            const copy = SEND_WORK_COPY.alreadySent(Poster);
            Alert.alert(copy.title, copy.message);
            onSent();
            return;
          }
          const sent = await completionService.submitCompletion({
            bounty_id: bountyId,
            hunter_id: hunterId,
            message: message.trim(),
            proof_items: proofItems,
          });
          if (!sent) throw new Error('No submission was returned');
          onSent();
        } catch (err) {
          console.error(`[${screen}] send failed`, err);
          const refusal = describeSubmissionRefusal(err);
          if (refusal) {
            onRefused?.();
            Alert.alert(refusal.title, refusal.message, [
              { text: 'OK', style: 'cancel', onPress: afterRefused },
              ...(seeJob ? [{ text: 'See the job', onPress: seeJob }] : []),
            ]);
            return;
          }
          const error = normalizeError(err, {
            operation: 'completion.submit',
            workflow: 'bounty',
            kind: 'write',
            idempotent: true,
            userMessage: "Your work wasn't sent. Please try again.",
            unknownOutcomeMessage: "We couldn't confirm your work was sent. Check the job before sending it again.",
          });
          if (!inModal) {
            presentError(error, { screen, onRetry: () => void perform(), onCheckStatus: seeJob });
            return;
          }
          reportError(error, { screen, recovery: 'retry_offered' });
          Alert.alert(error.outcome === 'unknown' ? error.title : SEND_WORK_COPY.notSent, error.message);
        } finally {
          setSending(false);
        }
      }),
    [flight]
  );

  const send = useCallback(() => {
    if (flight.busy) return;
    const { bountyId, hunterId, posterFirst, message, proofItems, uploading, reportOpen, addPhoto, removePhotos } = latest.current;
    const Poster = posterFirst ?? 'The poster';
    const say = (copy: { title: string; message: string }) => Alert.alert(copy.title, copy.message);

    if (!bountyId || !hunterId) return say(SEND_WORK_COPY.signedOut);
    if (reportOpen) return say(SEND_WORK_COPY.reportOpen);
    // A photo still on its way would be left out of the send.
    if (uploading) return say(SEND_WORK_COPY.uploading);
    if (!message.trim()) return say(SEND_WORK_COPY.noteNeeded(Poster));

    // Proof the poster couldn't open is never sent as if it were uploaded.
    const notUploaded = proofItemsNotUploaded(proofItems);
    if (notUploaded.length > 0) {
      const copy = notUploadedProofCopy(notUploaded.length, Poster);
      Alert.alert(copy.title, copy.message, [
        { text: 'Keep editing', style: 'cancel' },
        {
          text: notUploaded.length === 1 ? 'Remove it' : 'Remove them',
          style: 'destructive',
          onPress: () => removePhotos(notUploaded),
        },
      ]);
      return;
    }

    if (proofItems.length === 0) {
      const copy = SEND_WORK_COPY.noPhotos(Poster);
      Alert.alert(copy.title, copy.message, [
        { text: copy.add, style: 'cancel', onPress: addPhoto },
        { text: copy.send, onPress: () => void perform() },
      ]);
      return;
    }
    void perform();
  }, [flight, perform]);

  return { send, sending };
}
