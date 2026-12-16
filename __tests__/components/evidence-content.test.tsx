/**
 * Dispute evidence on screen. Photos and files people uploaded were listed by
 * name only, with no way to open them: not for the other side, and not for the
 * admin deciding who gets the money.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

jest.mock('expo-image', () => ({ Image: 'ExpoImage' }));
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
jest.mock('../../lib/services/private-media', () => ({
  ...jest.requireActual('../../lib/services/private-media'),
  mediaLink: async (url: string) => url.replace('token=old', 'token=fresh'),
}));
jest.mock('../../lib/supabase', () => ({ supabase: {} }));
const mockViewer = jest.fn((_props: any) => null);
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: (p: any) => mockViewer(p) }));

import { EvidenceContent, type EvidenceView } from '../../components/disputes/evidence-content';

const PHOTO = 'https://ref.supabase.co/storage/v1/object/sign/private-media/disputes/aaaaaaaa-0000-4000-8000-000000000001/bbbbbbbb-0000-4000-8000-000000000002/1-leak.jpg?token=old';
const item = (over: Partial<EvidenceView>): EvidenceView => ({ id: 'e1', type: 'text', content: '', ...over });
const image = (view: ReturnType<typeof render>) => view.UNSAFE_getByType('ExpoImage' as any);

beforeEach(() => jest.clearAllMocks());

it('shows a photo, and opens it full screen when tapped', async () => {
  const view = render(<EvidenceContent item={item({ type: 'image', content: PHOTO, description: 'Leak under the sink', mimeType: 'image/jpeg' })} />);
  await waitFor(() => expect(image(view).props.source.uri).toContain('token=fresh'));
  expect(view.getByText('Leak under the sink')).toBeTruthy();
  expect(mockViewer).not.toHaveBeenCalled();

  fireEvent.press(view.getByLabelText('Open Leak under the sink'));
  expect(mockViewer.mock.calls[0][0]).toMatchObject({
    visible: true,
    attachment: { remoteUri: PHOTO, name: 'Leak under the sink', mimeType: 'image/jpeg' },
  });
});

it('a photo that will not load still says what it is and can be opened', async () => {
  const view = render(<EvidenceContent item={item({ type: 'image', content: 'https://x.test/gone.jpg' })} />);
  await act(async () => { fireEvent(image(view), 'error', { error: '404' }); });
  expect(view.UNSAFE_queryByType('ExpoImage' as any)).toBeNull();
  expect(view.getByLabelText('Open gone.jpg')).toBeTruthy();
});

it('opens a document', () => {
  const view = render(<EvidenceContent item={item({ type: 'document', content: 'https://x.test/1-quote.pdf', mimeType: 'application/pdf', fileSize: 900 })} />);
  fireEvent.press(view.getByLabelText('Open 1-quote.pdf'));
  expect(mockViewer.mock.calls[0][0].attachment).toMatchObject({ mimeType: 'application/pdf', size: 900 });
});

it('shows a statement in full', () => {
  const long = 'They arrived two hours late. '.repeat(12).trim();
  const text = render(<EvidenceContent item={item({ type: 'text', content: long })} />).getByText(long);
  expect(text.props.numberOfLines).toBeUndefined();
});

it('opens web links only, and never runs anything else', async () => {
  const openURL = jest.fn().mockResolvedValue(true);
  // jest.setup's react-native has no Linking.
  jest.requireMock('react-native').Linking = { openURL };
  const good = render(<EvidenceContent item={item({ type: 'link', content: 'https://x.test/listing' })} />);
  fireEvent.press(good.getByText('https://x.test/listing'));
  expect(openURL).toHaveBeenCalledWith('https://x.test/listing');

  const bad = render(<EvidenceContent item={item({ type: 'link', content: 'javascript:alert(1)' })} />);
  fireEvent.press(bad.getByText('javascript:alert(1)'));
  expect(openURL).toHaveBeenCalledTimes(1);
});

it("says so when a photo only ever existed on the sender's phone", () => {
  const view = render(<EvidenceContent item={item({ type: 'image', content: 'file:///var/mobile/leak.jpg', description: 'Leak' })} />);
  expect(view.getByText('Leak never reached us')).toBeTruthy();
  expect(view.queryByLabelText('Open Leak')).toBeNull();
});
