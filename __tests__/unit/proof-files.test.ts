/**
 * Proof photos on the website (#1161). This code signs with the service role,
 * which can open any private file, and the list it signs from is written by
 * the helper. So what it refuses matters as much as what it returns.
 */
import { ownPrivateProofPath, proofFiles, signPrivateProof, type SubmissionProof } from '../../supabase/functions/_shared/proof-files';

const URL_ = 'https://ref.supabase.co';
const JOB = 'aaaaaaaa-0000-4000-8000-000000000001';
const HELPER = 'bbbbbbbb-0000-4000-8000-000000000002';
const OTHER = 'cccccccc-0000-4000-8000-000000000003';
const link = (path: string, kind = 'sign') => `${URL_}/storage/v1/object/${kind}/private-media/${path}${kind === 'sign' ? '?token=old' : ''}`;
const submission = (proof_items: unknown, over: Partial<SubmissionProof> = {}): SubmissionProof => ({ bounty_id: JOB, hunter_id: HELPER, proof_items, ...over });
const own = `proofs/${JOB}/${HELPER}/1-kitchen.jpg`;

const signer = () => {
  const createSignedUrls = jest.fn(async (paths: string[]) => ({
    data: paths.map(path => ({ path, signedUrl: `${link(path)}&fresh`, error: null as string | null })),
    error: null as unknown,
  }));
  return { createSignedUrls, storage: { from: jest.fn(() => ({ createSignedUrls })) } };
};

beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

describe('which private files may be opened', () => {
  it("this helper's proof on this job, signed or not", () => {
    expect(ownPrivateProofPath(link(own), submission([]), URL_)).toBe(own);
    expect(ownPrivateProofPath(link(own, 'authenticated'), submission([]), URL_)).toBe(own);
  });

  it.each([
    ["somebody else's chat photo", `messages/${JOB}/${HELPER}/1.jpg`],
    ['dispute evidence', `disputes/${JOB}/${HELPER}/1.jpg`],
    ["another helper's proof on the same job", `proofs/${JOB}/${OTHER}/1.jpg`],
    ["this helper's proof on another job", `proofs/${OTHER}/${HELPER}/1.jpg`],
    ['a path that climbs out', `proofs/${JOB}/${HELPER}/../${OTHER}/1.jpg`],
    ['an encoded one', `proofs/${JOB}/${HELPER}/%2e%2e%2f${OTHER}%2f1.jpg`],
    ['the folder itself', `proofs/${JOB}/${HELPER}/`],
  ])('never %s', (_name, path) => {
    expect(ownPrivateProofPath(link(path), submission([]), URL_)).toBeNull();
  });

  it('never a file on another project, or on a submission with no helper', () => {
    expect(ownPrivateProofPath(link(own).replace('ref.', 'evil.'), submission([]), URL_)).toBeNull();
    expect(ownPrivateProofPath(link(own), submission([], { hunter_id: null }), URL_)).toBeNull();
  });
});

describe('what the website gets', () => {
  it('signs private proof in one call and leaves public proof as it is', async () => {
    const { storage, createSignedUrls } = signer();
    const pub = `${URL_}/storage/v1/object/public/bounty-attachments/bounties/${JOB}/proofs/0.jpg`;
    const items = [
      { type: 'image', name: 'Kitchen', remoteUri: link(own), uri: 'file:///phone/1.jpg' },
      { type: 'image', name: '  ', url: pub },
      { type: 'file', name: 'Receipt', url: link(own.replace('1-kitchen.jpg', '2-receipt.pdf'), 'authenticated') },
    ];
    const s = submission(items);
    const links = await signPrivateProof(storage, [s, submission(JSON.stringify(items))], URL_);
    expect(storage.from).toHaveBeenCalledWith('private-media');
    expect(createSignedUrls).toHaveBeenCalledTimes(1);
    expect(createSignedUrls.mock.calls[0][0]).toEqual([own, own.replace('1-kitchen.jpg', '2-receipt.pdf')]);
    expect(proofFiles(s, URL_, links)).toEqual([
      { name: 'Kitchen', type: 'image', url: `${link(own)}&fresh` },
      { name: 'Attachment', type: 'image', url: pub },
      { name: 'Receipt', type: 'file', url: `${link(own.replace('1-kitchen.jpg', '2-receipt.pdf'))}&fresh` },
    ]);
  });

  it('asks for nothing when there is nothing private', async () => {
    const { storage } = signer();
    await signPrivateProof(storage, [submission([]), submission('not json'), submission({ url: link(own) }), submission([null, 'x'])], URL_);
    expect(storage.from).not.toHaveBeenCalled();
  });

  it('leaves out device paths, other sites, and files that could not be signed', async () => {
    const { storage, createSignedUrls } = signer();
    createSignedUrls.mockResolvedValue({ data: [{ path: own, signedUrl: null as unknown as string, error: 'Object not found' }], error: null });
    const s = submission([{ url: 'file:///a.jpg' }, { url: 'https://evil.example/a.jpg' }, { url: link(own) }]);
    expect(proofFiles(s, URL_, await signPrivateProof(storage, [s], URL_))).toEqual([]);
  });

  it('still answers when storage is down', async () => {
    const { storage, createSignedUrls } = signer();
    createSignedUrls.mockResolvedValue({ data: null as any, error: new Error('503') });
    await expect(signPrivateProof(storage, [submission([{ url: link(own) }])], URL_)).resolves.toEqual(new Map());
  });
});
