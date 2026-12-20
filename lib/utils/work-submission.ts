/**
 * Sending finished work (completion_submissions): which proof can be sent,
 * and what the server's refusals mean in plain words.
 *
 * The server's guard (fn_completion_submissions_guard) refuses a submission
 * with a fixed code in the error message:
 *  - submission_requires_in_progress_bounty: <status>  the job isn't in progress
 *  - submission_requires_accepted_hunter               not the helper on this job
 *  - submission_already_pending (SQLSTATE 23505)       the work is already with the poster
 */

/** Thrown by completionService.submitCompletion before sending proof nobody else could open. */
export const PROOF_NOT_UPLOADED = 'proof_not_uploaded';

export interface SubmissionRefusal {
  title: string;
  message: string;
}

const PROOF_NOT_UPLOADED_REFUSAL: SubmissionRefusal = {
  title: "Some photos didn't upload",
  message: "Remove the photos that didn't upload, add them again, then send your work.",
};

/**
 * What can stop a send before it leaves the phone, said the same way on the
 * job page and in the chat. `Poster` starts a sentence ("Lee", "The poster").
 */
export const SEND_WORK_COPY = {
  signedOut: { title: 'Sign in to send your work', message: 'Your session ended. Copy your note first: signing in again can clear it.' },
  reportOpen: {
    title: 'Sending is paused',
    message: "There's an open report on this job. Work can't be sent until Bounty settles it.",
  },
  uploading: { title: 'A photo is still uploading', message: 'Send once it has finished.' },
  noteNeeded: (Poster: string) => ({
    title: 'Add a short note',
    message: `${Poster} needs to know what you did. A sentence is enough.`,
  }),
  noPhotos: (Poster: string) => ({
    title: 'Send without photos?',
    message: `A photo lets ${Poster === 'The poster' ? 'the poster' : Poster} see the work, and it's your proof if anyone asks later.`,
    add: 'Add a photo',
    send: 'Send without photos',
  }),
  alreadySent: (Poster: string) => ({
    title: 'Already sent',
    message: `${Poster} already has your work for this job and will check it.`,
  }),
  notSent: "That didn't send",
};

/** Shown when a draft is picked up again, so nobody wonders where it came from. */
export function restoredWorkCopy(hasNote: boolean, photos: number): string {
  const parts = [hasNote ? 'your note' : null, photos === 1 ? 'your photo' : photos > 1 ? `your ${photos} photos` : null].filter(Boolean);
  return `We kept ${parts.join(' and ') || 'what you had'} from last time.`;
}

/** Before sending: `count` attached photos only exist on this device. */
export function notUploadedProofCopy(count: number, posterName: string): SubmissionRefusal {
  const one = count === 1;
  return {
    title: one ? "A photo didn't upload" : `${count} photos didn't upload`,
    message: `${posterName} couldn't see ${one ? 'it' : 'them'}. Remove ${one ? 'it' : 'them'} and add ${one ? 'it' : 'them'} again before you send.`,
  };
}

/** After a pick where some files uploaded and `failed` didn't. */
export function partialUploadCopy(failed: number): SubmissionRefusal {
  const one = failed === 1;
  return {
    title: one ? "A photo didn't upload" : `${failed} photos didn't upload`,
    message: `The others were added. Add the missing ${one ? 'one' : 'ones'} again before you send.`,
  };
}

/** True for an address another person's device can open. A local cache key or file path is not one. */
export function isRemoteProofUrl(url: unknown): boolean {
  return typeof url === 'string' && /^https?:\/\/\S+$/i.test(url.trim());
}

/**
 * Proof items whose shared address (`url`, or `remoteUri` from the upload
 * hook) is not an http(s) URL: they only exist on this device.
 */
export function proofItemsNotUploaded<T extends { url?: string | null; remoteUri?: string | null }>(
  items: readonly T[] | null | undefined
): T[] {
  return (items ?? []).filter((item) => !isRemoteProofUrl(item?.url || item?.remoteUri));
}

function messageOf(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return '';
}

function codeOf(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' || typeof code === 'number' ? String(code) : '';
}

/** The server already holds a pending submission from this helper for this job. */
export function isSubmissionAlreadyPending(err: unknown): boolean {
  return codeOf(err) === '23505' || messageOf(err).includes('submission_already_pending');
}

/**
 * Plain words for a submission refused for a reason that sending again won't
 * fix. Null for anything else (connection, server fault), which the caller
 * reports as a failure the person can retry.
 */
export function describeSubmissionRefusal(err: unknown): SubmissionRefusal | null {
  const message = messageOf(err);
  if (codeOf(err) === PROOF_NOT_UPLOADED || message.includes(PROOF_NOT_UPLOADED)) {
    return PROOF_NOT_UPLOADED_REFUSAL;
  }
  if (message.includes('submission_requires_in_progress_bounty')) {
    const status = /submission_requires_in_progress_bounty:\s*([a-z_]+)/.exec(message)?.[1] ?? '';
    if (status === 'cancelled') {
      return { title: 'This job was cancelled', message: "Your work wasn't sent because the job was cancelled." };
    }
    if (status === 'cancellation_requested') {
      return {
        title: 'Cancellation requested',
        message: "Your work wasn't sent. Someone asked to cancel this job, so work can't be sent until that's answered.",
      };
    }
    if (status === 'completed' || status === 'archived') {
      return { title: 'This job is already finished', message: "Your work wasn't sent because this job is already finished." };
    }
    return { title: "This job isn't in progress", message: "Your work wasn't sent because this job isn't in progress any more." };
  }
  if (message.includes('submission_requires_accepted_hunter')) {
    return {
      title: "You're not the helper on this job",
      message: "Your work wasn't sent because this job isn't assigned to you any more.",
    };
  }
  return null;
}
