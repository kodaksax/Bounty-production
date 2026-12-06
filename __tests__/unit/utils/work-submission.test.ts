/**
 * Sending finished work: which proof can be sent (HUN-04), and the server's
 * refusals in plain words (HUN-09).
 */
import {
  describeSubmissionRefusal,
  isRemoteProofUrl,
  isSubmissionAlreadyPending,
  notUploadedProofCopy,
  partialUploadCopy,
  PROOF_NOT_UPLOADED,
  proofItemsNotUploaded,
} from '../../../lib/utils/work-submission';

describe('isRemoteProofUrl', () => {
  it('accepts http(s) URLs only', () => {
    expect(isRemoteProofUrl('https://cdn.example.com/proofs/a.jpg')).toBe(true);
    expect(isRemoteProofUrl('http://example.com/a.jpg')).toBe(true);
  });

  it('rejects on-device cache keys, file paths and empty values', () => {
    expect(isRemoteProofUrl('attachment-cache-proofs/a.jpg')).toBe(false);
    expect(isRemoteProofUrl('file:///data/user/0/cache/a.jpg')).toBe(false);
    expect(isRemoteProofUrl('content://media/external/images/1')).toBe(false);
    expect(isRemoteProofUrl('')).toBe(false);
    expect(isRemoteProofUrl(undefined)).toBe(false);
    expect(isRemoteProofUrl(null)).toBe(false);
  });
});

describe('proofItemsNotUploaded', () => {
  it('reads url first, then remoteUri (the upload hook shape)', () => {
    const ok1 = { id: '1', url: 'https://x.test/1.jpg' };
    const ok2 = { id: '2', remoteUri: 'https://x.test/2.jpg' };
    const local1 = { id: '3', url: 'attachment-cache-proofs/3.jpg' };
    const local2 = { id: '4', remoteUri: 'attachment-cache-proofs/4.jpg', uri: 'file:///4.jpg' };
    const none = { id: '5', uri: 'file:///5.jpg' };
    expect(proofItemsNotUploaded([ok1, ok2, local1, local2, none] as any[]).map((p) => p.id)).toEqual(['3', '4', '5']);
  });

  it('is empty for no proof', () => {
    expect(proofItemsNotUploaded([])).toEqual([]);
    expect(proofItemsNotUploaded(undefined)).toEqual([]);
  });
});

describe('isSubmissionAlreadyPending', () => {
  it('matches the guard code and its SQLSTATE', () => {
    expect(isSubmissionAlreadyPending({ code: '23505', message: 'duplicate' })).toBe(true);
    expect(isSubmissionAlreadyPending({ code: 'P0001', message: 'submission_already_pending' })).toBe(true);
    expect(isSubmissionAlreadyPending(new Error('submission_already_pending'))).toBe(true);
  });

  it('does not match other failures', () => {
    expect(isSubmissionAlreadyPending({ code: '42501', message: 'submission_requires_accepted_hunter' })).toBe(false);
    expect(isSubmissionAlreadyPending(new Error('Network request failed'))).toBe(false);
    expect(isSubmissionAlreadyPending(null)).toBe(false);
  });
});

describe('describeSubmissionRefusal', () => {
  it('a cancelled job says so', () => {
    const r = describeSubmissionRefusal({ code: '42501', message: 'submission_requires_in_progress_bounty: cancelled' });
    expect(r?.title).toBe('This job was cancelled');
    expect(r?.message).toMatch(/wasn't sent/);
  });

  it('distinguishes a pending cancellation, a finished job and any other status', () => {
    expect(describeSubmissionRefusal(new Error('submission_requires_in_progress_bounty: cancellation_requested'))?.title).toBe(
      'Cancellation requested'
    );
    expect(describeSubmissionRefusal(new Error('submission_requires_in_progress_bounty: completed'))?.title).toBe(
      'This job is already finished'
    );
    expect(describeSubmissionRefusal(new Error('submission_requires_in_progress_bounty: open'))?.title).toBe(
      "This job isn't in progress"
    );
  });

  it('a helper who is no longer on the job is told so', () => {
    expect(describeSubmissionRefusal({ code: '42501', message: 'submission_requires_accepted_hunter' })?.title).toBe(
      "You're not the helper on this job"
    );
  });

  it('proof that never uploaded', () => {
    expect(describeSubmissionRefusal({ code: PROOF_NOT_UPLOADED, message: 'x' })?.title).toBe("Some photos didn't upload");
  });

  it('leaves retryable failures to the caller', () => {
    expect(describeSubmissionRefusal(new Error('Network request failed'))).toBeNull();
    expect(describeSubmissionRefusal({ code: '500', message: 'Internal error' })).toBeNull();
    expect(describeSubmissionRefusal(undefined)).toBeNull();
  });
});

describe('copy', () => {
  it('counts photos', () => {
    expect(notUploadedProofCopy(1, 'Pat').title).toBe("A photo didn't upload");
    expect(notUploadedProofCopy(2, 'Pat').title).toBe("2 photos didn't upload");
    expect(notUploadedProofCopy(2, 'Pat').message).toMatch(/^Pat couldn't see them/);
    expect(partialUploadCopy(1).title).toBe("A photo didn't upload");
    expect(partialUploadCopy(3).message).toMatch(/missing ones/);
  });
});
