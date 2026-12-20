/**
 * Links to chat photos, dispute evidence and completion proof (#1161).
 * The bucket is private, so what matters is that a file is always found again
 * from the link stored with it, however old that link is.
 */
const mockSignOne = jest.fn();
const mockSignMany = jest.fn();
const mockFrom = jest.fn((bucket: string) => ({
  createSignedUrl: mockSignOne,
  createSignedUrls: mockSignMany,
  getPublicUrl: (path: string) => ({ data: { publicUrl: `https://ref.supabase.co/storage/v1/object/public/${bucket}/${path}` } }),
}));
jest.mock('../../../lib/supabase', () => ({ supabase: { storage: { from: (b: string) => mockFrom(b) } } }));

import {
  knownMediaLink,
  mediaLink,
  privateMediaFolder,
  privateMediaPath,
  resetMediaLinks,
  savedMediaLink,
} from '../../../lib/services/private-media';

const CHAT = 'AAAAAAAA-0000-4000-8000-000000000001';
const ME = 'bbbbbbbb-0000-4000-8000-000000000002';
const BASE = 'https://ref.supabase.co/storage/v1/object';
const path = (n: number) => `messages/aaaaaaaa-0000-4000-8000-000000000001/${ME}/${n}-photo.jpg`;
const saved = (n: number) => `${BASE}/sign/private-media/${path(n)}?token=old`;
const signed = (p: string, token = 'new') => ({ path: p, signedUrl: `${BASE}/sign/private-media/${p}?token=${token}`, error: null });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  resetMediaLinks();
  mockSignMany.mockImplementation(async (paths: string[]) => ({ data: paths.map(p => signed(p)), error: null }));
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('privateMediaFolder', () => {
  it('puts the scope and the uploader in the path, lower case like the database compares them', () => {
    expect(privateMediaFolder('messages', CHAT, ME)).toBe(`messages/${CHAT.toLowerCase()}/${ME}`);
  });

  it.each([
    ['no conversation yet', null, ME],
    ['not signed in', CHAT, null],
    ['the placeholder user id', CHAT, 'current-user'],
    ['a path trick', '../proofs', ME],
  ])('is null for %s', (_name, scope, uploader) => {
    expect(privateMediaFolder('messages', scope, uploader)).toBeNull();
  });
});

describe('privateMediaPath', () => {
  it('finds the file in a signed link and in an unsigned one', () => {
    expect(privateMediaPath(saved(1))).toBe(path(1));
    expect(privateMediaPath(`${BASE}/authenticated/private-media/${path(1)}`)).toBe(path(1));
    expect(privateMediaPath(`https://cdn.bounty.example/storage/v1/object/sign/private-media/${path(1)}?token=x`)).toBe(path(1));
  });

  it('decodes names the way storage encoded them', () => {
    expect(privateMediaPath(`${BASE}/sign/private-media/disputes/x/y/my%20receipt.pdf?token=a`)).toBe('disputes/x/y/my receipt.pdf');
    expect(privateMediaPath(`${BASE}/sign/private-media/disputes/x/y/50%25%.pdf?token=a`)).toBe('disputes/x/y/50%25%.pdf');
  });

  it.each([
    ['a public photo', `${BASE}/public/bounty-attachments/messages/1-photo.jpg`],
    ["another bucket's signed link", `${BASE}/sign/verification-docs/a/b.jpg?token=x`],
    ['a file on this phone', 'file:///cache/photo.jpg'],
    ['nothing', undefined],
  ])('is null for %s', (_name, url) => {
    expect(privateMediaPath(url)).toBeNull();
  });
});

describe('savedMediaLink', () => {
  it('signs for a week, so app versions that just draw the link still can', async () => {
    mockSignOne.mockResolvedValue({ data: { signedUrl: saved(1) }, error: null });
    await expect(savedMediaLink(path(1))).resolves.toBe(saved(1));
    expect(mockSignOne).toHaveBeenCalledWith(path(1), 7 * 24 * 60 * 60);
  });

  it.each([
    ['the server refuses', () => mockSignOne.mockResolvedValue({ data: null, error: { message: 'no' } })],
    ['the connection drops', () => mockSignOne.mockRejectedValue(new Error('Network request failed'))],
  ])('keeps the upload when %s, with a link this app can still open', async (_name, arrange) => {
    arrange();
    const link = await savedMediaLink(path(1));
    expect(link).toBe(`${BASE}/authenticated/private-media/${path(1)}`);
    expect(privateMediaPath(link)).toBe(path(1));
  });
});

describe('mediaLink', () => {
  it('returns any other link unchanged, without asking the server', async () => {
    const url = `${BASE}/public/bounty-attachments/bounties/1/a.jpg`;
    await expect(mediaLink(url)).resolves.toBe(url);
    expect(knownMediaLink(url)).toBe(url);
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('asks once for a whole thread of photos', async () => {
    const links = await Promise.all([1, 2, 3, 2].map(n => mediaLink(saved(n))));
    expect(mockSignMany).toHaveBeenCalledTimes(1);
    expect(mockSignMany).toHaveBeenCalledWith([path(1), path(2), path(3)], 3600);
    expect(links[1]).toBe(signed(path(2)).signedUrl);
    expect(links[3]).toBe(links[1]);
  });

  it('remembers a link, and replaces it before it runs out', async () => {
    jest.useFakeTimers();
    await mediaLink(saved(1));
    await mediaLink(saved(1));
    expect(mockSignMany).toHaveBeenCalledTimes(1);
    expect(knownMediaLink(saved(1))).toBe(signed(path(1)).signedUrl);

    jest.setSystemTime(Date.now() + 56 * 60 * 1000);
    expect(knownMediaLink(saved(1))).toBeNull();
    await mediaLink(saved(1));
    expect(mockSignMany).toHaveBeenCalledTimes(2);
  });

  it('asks again when told the remembered link was refused', async () => {
    await mediaLink(saved(1));
    mockSignMany.mockResolvedValue({ data: [signed(path(1), 'newer')], error: null });
    await expect(mediaLink(saved(1), { fresh: true })).resolves.toContain('token=newer');
  });

  it('one file that is gone does not take the others with it', async () => {
    mockSignMany.mockResolvedValue({ data: [signed(path(1)), { path: path(2), signedUrl: null, error: 'Object not found' }], error: null });
    const [one, two, three] = await Promise.allSettled([mediaLink(saved(1)), mediaLink(saved(2)), mediaLink(saved(3))]);
    expect(one.status).toBe('fulfilled');
    expect(two).toMatchObject({ status: 'rejected', reason: new Error('Object not found') });
    expect(three.status).toBe('rejected');
  });

  it('fails everyone who was waiting when the request fails, then works again', async () => {
    mockSignMany.mockRejectedValueOnce(new Error('offline'));
    await expect(mediaLink(saved(1))).rejects.toThrow('offline');
    await expect(mediaLink(saved(1))).resolves.toContain('token=new');
  });
});
