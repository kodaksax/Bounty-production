jest.mock('../../../lib/services/storage-service', () => ({
  storageService: {
    uploadFile: jest.fn().mockResolvedValue({ success: true, url: 'https://example.test/obj' }),
  },
}));

import { attachmentService } from '../../../lib/services/attachment-service';
import { storageService } from '../../../lib/services/storage-service';

const uploadFile = storageService.uploadFile as jest.Mock;

describe('attachmentService.upload contentType forwarding', () => {
  beforeEach(() => uploadFile.mockClear());

  it('forwards a real MIME type as the storage contentType', async () => {
    await attachmentService.upload({ id: '1', name: 'a', uri: 'file:///a.jpg', mimeType: 'image/jpeg' } as any);
    expect(uploadFile.mock.calls[0][1].contentType).toBe('image/jpeg');
  });

  it.each(['image', 'video', '', undefined])(
    'omits a non-MIME value (%p) so storage-service sniffs the URI instead',
    async (mimeType) => {
      await attachmentService.upload({ id: '1', name: 'a', uri: 'file:///a.jpg', mimeType } as any);
      expect(uploadFile.mock.calls[0][1].contentType).toBeUndefined();
    }
  );
});

describe('attachmentService.upload remote-only', () => {
  beforeEach(() => uploadFile.mockReset());

  it('treats a device-only cache key as a failed upload', async () => {
    // Avatars, portfolio items and dispute evidence are seen by other people;
    // a key that only opens on this device must never be saved as their URL.
    uploadFile.mockResolvedValue({
      success: true,
      url: 'attachment-cache-uploads/123-a.jpg',
      fallbackToLocal: true,
    });
    jest.spyOn(console, 'error').mockImplementationOnce(() => {});

    const result = await attachmentService.upload({ id: '1', name: 'a.jpg', uri: 'file:///a.jpg' } as any);

    expect(result.status).toBe('failed');
    expect(result.remoteUri).toBeUndefined();
  });

  it('marks a remote upload as uploaded', async () => {
    uploadFile.mockResolvedValue({ success: true, url: 'https://example.test/obj' });

    const result = await attachmentService.upload({ id: '1', name: 'a.jpg', uri: 'file:///a.jpg' } as any);

    expect(result.status).toBe('uploaded');
    expect(result.remoteUri).toBe('https://example.test/obj');
  });
});
