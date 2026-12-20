/**
 * MediaImage draws a stored link that may be private and may be months old
 * (#1161). Drawn directly, such a link stops working a week after the upload.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

jest.mock('expo-image', () => ({ Image: 'ExpoImage' }));
const mockMediaLink = jest.fn();
const mockKnown = jest.fn();
jest.mock('../../lib/services/private-media', () => ({
  ...jest.requireActual('../../lib/services/private-media'),
  mediaLink: (...args: unknown[]) => mockMediaLink(...args),
  knownMediaLink: (url: string) => mockKnown(url),
}));
jest.mock('../../lib/supabase', () => ({ supabase: {} }));

import { MediaImage } from '../../components/ui/media-image';

const BASE = 'https://ref.supabase.co/storage/v1/object';
const PATH = 'messages/aaaaaaaa-0000-4000-8000-000000000001/bbbbbbbb-0000-4000-8000-000000000002/1-photo.jpg';
const STORED = `${BASE}/sign/private-media/${PATH}?token=old`;
const OTHER = STORED.replace('1-photo', '2-photo');
const PUBLIC = `${BASE}/public/bounty-attachments/bounties/1/a.jpg`;

const source = (view: ReturnType<typeof render>) => view.UNSAFE_getByType('ExpoImage' as any).props.source;

beforeEach(() => {
  jest.clearAllMocks();
  mockKnown.mockReturnValue(null);
  mockMediaLink.mockImplementation(async (url: string, o?: { fresh?: boolean }) => url.replace('token=old', o?.fresh ? 'token=fresher' : 'token=fresh'));
});

it('draws a public link on the first frame and never asks for another', () => {
  const view = render(<MediaImage uri={PUBLIC} />);
  expect(source(view)).toEqual({ uri: PUBLIC });
  expect(mockMediaLink).not.toHaveBeenCalled();
});

it('draws a private file with a fresh link, under a cache key that stays the same', async () => {
  const view = render(<MediaImage uri={STORED} />);
  expect(source(view)).toBeNull();
  await waitFor(() => expect(source(view)).toEqual({ uri: STORED.replace('old', 'fresh'), cacheKey: PATH }));
});

it('uses a remembered link straight away, so scrolling back does not flicker', async () => {
  mockKnown.mockReturnValue('https://remembered');
  mockMediaLink.mockResolvedValue('https://remembered');
  const view = render(<MediaImage uri={STORED} />);
  expect(source(view)).toEqual({ uri: 'https://remembered', cacheKey: PATH });
  // It stays put even once the remembered link would no longer be handed out.
  await act(async () => {});
  mockKnown.mockReturnValue(null);
  view.rerender(<MediaImage uri={STORED} />);
  expect(source(view)).toEqual({ uri: 'https://remembered', cacheKey: PATH });
});

it('falls back to the stored link when no new one can be made', async () => {
  mockMediaLink.mockRejectedValue(new Error('offline'));
  const view = render(<MediaImage uri={STORED} />);
  await waitFor(() => expect(source(view)).toEqual({ uri: STORED, cacheKey: PATH }));
});

it('asks for one more link when the photo fails to load, then reports the failure', async () => {
  const onError = jest.fn();
  const view = render(<MediaImage uri={STORED} onError={onError} />);
  await waitFor(() => expect(source(view)?.uri).toContain('token=fresh'));

  fireEvent(view.UNSAFE_getByType('ExpoImage' as any), 'error', { error: '400' });
  expect(onError).not.toHaveBeenCalled();
  await waitFor(() => expect(source(view)?.uri).toContain('token=fresher'));

  fireEvent(view.UNSAFE_getByType('ExpoImage' as any), 'error', { error: '400' });
  expect(onError).toHaveBeenCalledTimes(1);
});

it('reports a broken public photo at once', () => {
  const onError = jest.fn();
  const view = render(<MediaImage uri={PUBLIC} onError={onError} />);
  fireEvent(view.UNSAFE_getByType('ExpoImage' as any), 'error', { error: '404' });
  expect(onError).toHaveBeenCalledTimes(1);
});

it('never shows one photo in the row of another that was reused while its link was on the way', async () => {
  const answers: Record<string, (v: string) => void> = {};
  mockMediaLink.mockImplementation((url: string) => new Promise<string>(resolve => { answers[url] = resolve; }));
  const view = render(<MediaImage uri={STORED} />);
  view.rerender(<MediaImage uri={OTHER} />);
  await act(async () => {
    answers[OTHER]('https://second');
    answers[STORED]('https://first');
  });
  expect(source(view).uri).toBe('https://second');
});
