/**
 * getProfileAvatarUrl builds the avatar for the chat list and new chats.
 *
 * Every profile photo in production is stored as the full public URL
 * (lib/services/avatar-service.ts; 219 of 219 on 2026-12-22). The helper used
 * to pass that URL to the Profilepictures bucket's getPublicUrl, producing
 * `.../Profilepictures/https://...`, which storage rejects with a 400, so
 * everyone with a photo showed as initials in chat (PostHog Inbox
 * 01a27be1-1b31-7859-91ab-9e03046812c4).
 */
const mockGetPublicUrl = jest.fn((path: string) => ({
  data: { publicUrl: `https://project.supabase.co/storage/v1/object/public/Profilepictures/${path}` },
}));

jest.mock('../../../lib/supabase', () => ({
  supabase: {
    storage: { from: jest.fn(() => ({ getPublicUrl: (path: string) => mockGetPublicUrl(path) })) },
  },
}));
jest.mock('../../../lib/services/monitoring', () => ({
  reportError: jest.fn(),
  logClientError: jest.fn(),
  logClientInfo: jest.fn(),
}));

import { getProfileAvatarUrl } from '../../../lib/services/supabase-messaging';

describe('getProfileAvatarUrl', () => {
  beforeEach(() => mockGetPublicUrl.mockClear());

  it('returns a stored full URL unchanged', () => {
    const url = 'https://project.supabase.co/storage/v1/object/public/attachments/avatars/u1/photo.jpg';
    expect(getProfileAvatarUrl(url)).toBe(url);
    expect(mockGetPublicUrl).not.toHaveBeenCalled();
  });

  it('accepts http and any letter case in the scheme', () => {
    expect(getProfileAvatarUrl('HTTPS://cdn.example.com/a.png')).toBe('HTTPS://cdn.example.com/a.png');
    expect(getProfileAvatarUrl('http://cdn.example.com/a.png')).toBe('http://cdn.example.com/a.png');
    expect(mockGetPublicUrl).not.toHaveBeenCalled();
  });

  it('never nests a full URL inside a storage path', () => {
    const out = getProfileAvatarUrl(' https://cdn.example.com/a.png ');
    expect(out).toBe('https://cdn.example.com/a.png');
    expect(out).not.toMatch(/Profilepictures\/https?:/);
  });

  it('still resolves a bare storage path against the Profilepictures bucket', () => {
    expect(getProfileAvatarUrl('u1/photo.jpg')).toBe(
      'https://project.supabase.co/storage/v1/object/public/Profilepictures/u1/photo.jpg'
    );
    expect(mockGetPublicUrl).toHaveBeenCalledWith('u1/photo.jpg');
  });

  it('returns undefined for no avatar', () => {
    expect(getProfileAvatarUrl(null)).toBeUndefined();
    expect(getProfileAvatarUrl(undefined)).toBeUndefined();
    expect(getProfileAvatarUrl('   ')).toBeUndefined();
    expect(mockGetPublicUrl).not.toHaveBeenCalled();
  });
});
