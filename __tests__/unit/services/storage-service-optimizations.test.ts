import { storageService } from '../../../lib/services/storage-service';
import { getMediaKind } from '../../../lib/utils/message-media';

// Mock dependencies
jest.mock('../../../lib/supabase', () => ({
  supabase: {
    storage: {
      from: jest.fn().mockReturnThis(),
      upload: jest.fn(),
      getPublicUrl: jest.fn(),
      remove: jest.fn(),
    },
  },
}));

jest.mock('base64-arraybuffer', () => ({
  decode: jest.fn((base64: string) => {
    // Simple mock: create an ArrayBuffer with length based on base64 string
    const buffer = new ArrayBuffer(Math.ceil((base64.length * 3) / 4));
    return buffer;
  }),
}));

jest.mock('../../../lib/utils/fs-utils', () => ({
  cacheDirectory: '/mock/cache/',
  copyTo: jest.fn(),
  readAsBase64: jest.fn(),
  writeBase64ToFile: jest.fn(),
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    setItem: jest.fn(),
    getItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));

const { supabase } = require('../../../lib/supabase');
const { readAsBase64 } = require('../../../lib/utils/fs-utils');

describe('storage-service - Upload Optimizations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // #1291: a type the bucket refuses is an answer about the file. It must not
  // be retried, reported as an app failure, or blamed on the connection.
  describe('a file type the bucket refuses', () => {
    it('returns unsupportedType with plain copy, and is not reported as an error', async () => {
      supabase.storage.upload = jest.fn().mockResolvedValue({
        data: null,
        error: new Error('mime type text/xml is not supported'),
      });
      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
      });
      const monitoring = require('../../../lib/services/monitoring');
      const reportSpy = jest.spyOn(monitoring, 'reportError');

      const result = await storageService.uploadFile('file://feed.xml', {
        bucket: 'private-media',
        path: 'messages/feed.xml',
        contentType: 'text/xml',
      });

      expect(result).toEqual({
        success: false,
        error: expect.stringContaining('photos, videos'),
        unsupportedType: true,
      });
      expect(result.error).not.toMatch(/connection/i);
      expect(reportSpy).not.toHaveBeenCalled();
      reportSpy.mockRestore();
    });

    it('still reports any other refusal, so the spy above is meaningful', async () => {
      supabase.storage.upload = jest.fn().mockResolvedValue({
        data: null,
        error: new Error('new row violates row-level security policy'),
      });
      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
      });
      const monitoring = require('../../../lib/services/monitoring');
      const reportSpy = jest.spyOn(monitoring, 'reportError');

      const result = await storageService.uploadFile('file://photo.jpg', {
        bucket: 'private-media',
        path: 'messages/photo.jpg',
        contentType: 'image/jpeg',
      });

      expect(result.success).toBe(false);
      expect(result.unsupportedType).toBeUndefined();
      expect(reportSpy).toHaveBeenCalled();
      reportSpy.mockRestore();
    });
  });

  describe('withTimeout', () => {
    it('should resolve when promise completes before timeout', async () => {
      const mockUpload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.upload = mockUpload;
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.jpg' },
      });

      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      const result = await storageService.uploadFile('file://test.jpg', {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
      });

      expect(result.success).toBe(true);
    });

    it('should clear timeout when promise completes', async () => {
      const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
      
      const mockUpload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.upload = mockUpload;
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.jpg' },
      });

      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      await storageService.uploadFile('file://test.jpg', {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
      });

      // Timeout should have been cleared
      expect(clearTimeoutSpy).toHaveBeenCalled();
    });
  });

  describe('Promise.any polyfill', () => {
    it('should resolve with first successful method', async () => {
      const mockUpload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.upload = mockUpload;
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.jpg' },
      });

      // Mock fetch to succeed quickly
      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      const result = await storageService.uploadFile('file://test.jpg', {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
      });

      expect(result.success).toBe(true);
      expect(result.url).toBe('https://example.com/file.jpg');
    });

    it('should try base64 fallback when fetch methods fail', async () => {
      const mockUpload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.upload = mockUpload;
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.jpg' },
      });

      // Mock fetch to fail
      global.fetch = jest.fn().mockRejectedValue(new Error('Fetch failed'));

      // Mock base64 to succeed
      readAsBase64.mockResolvedValue('base64data');

      const result = await storageService.uploadFile('file://test.jpg', {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
      });

      expect(result.success).toBe(true);
      expect(readAsBase64).toHaveBeenCalled();
    });

    it('should handle data URI directly', async () => {
      const mockUpload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.upload = mockUpload;
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.jpg' },
      });

      const dataUri = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

      const result = await storageService.uploadFile(dataUri, {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
      });

      expect(result.success).toBe(true);
      // Should not call fetch for data URI
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('progress callbacks', () => {
    it('should call onProgress at key milestones', async () => {
      const mockUpload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.upload = mockUpload;
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.jpg' },
      });

      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      const progressCallback = jest.fn();

      await storageService.uploadFile('file://test.jpg', {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
        onProgress: progressCallback,
      });

      // Should call progress at various stages
      expect(progressCallback).toHaveBeenCalledWith(0.1); // Initial
      expect(progressCallback).toHaveBeenCalledWith(0.3); // Before conversion
      expect(progressCallback).toHaveBeenCalledWith(0.5); // After conversion
      expect(progressCallback).toHaveBeenCalledWith(0.9); // After upload
      expect(progressCallback).toHaveBeenCalledWith(1.0); // Complete
    });
  });

  describe('error handling', () => {
    // A device-only cache key used to come back as success:true, and proof
    // photos, dispute evidence, avatars and banners were saved with it: the
    // other person saw a broken file. A failed upload is now a failure.
    it('reports a failed upload as a failure, with no local copy, by default', async () => {
      const AsyncStorage = require('@react-native-async-storage/async-storage').default;
      AsyncStorage.setItem.mockResolvedValue(undefined);

      // Mock Supabase to fail
      supabase.storage.upload = jest.fn().mockRejectedValue(new Error('Upload failed'));

      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      const result = await storageService.uploadFile('file://test.jpg', {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
      });

      expect(result.success).toBe(false);
      expect(result.url).toBeUndefined();
      expect(result.fallbackToLocal).toBeUndefined();
      expect(result.error).toBe("We couldn't upload this file.");
      expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    });

    it('reports an upload error returned (not thrown) by Supabase as a failure', async () => {
      supabase.storage.upload = jest
        .fn()
        .mockResolvedValue({ data: null, error: { message: 'new row violates row-level security policy' } });
      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      const result = await storageService.uploadFile('file://test.jpg', {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
      });

      expect(result.success).toBe(false);
      expect(result.error).not.toMatch(/row-level|policy/);
    });

    it('keeps a local copy only when the caller opts in', async () => {
      const AsyncStorage = require('@react-native-async-storage/async-storage').default;
      AsyncStorage.setItem.mockResolvedValue(undefined);
      supabase.storage.upload = jest.fn().mockRejectedValue(new Error('Upload failed'));
      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      const result = await storageService.uploadFile('file://test.jpg', {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
        allowLocalFallback: true,
      });

      expect(result.success).toBe(true);
      expect(result.fallbackToLocal).toBe(true);
      expect(result.url).toMatch(/^attachment-cache-/);
    });

    it('removes a file that lands after its upload timed out, so it is not orphaned', async () => {
      jest.useFakeTimers();
      try {
        let finishUpload: (value: unknown) => void = () => {};
        supabase.storage.upload = jest.fn(
          () => new Promise(resolve => {
            finishUpload = resolve;
          })
        );
        supabase.storage.remove = jest.fn().mockResolvedValue({ data: [], error: null });
        global.fetch = jest.fn().mockResolvedValue({
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        const pending = storageService.uploadFile('file://slow.jpg', {
          bucket: 'test-bucket',
          path: 'test/slow.jpg',
        });
        await jest.advanceTimersByTimeAsync(30000);
        const result = await pending;

        expect(result.success).toBe(false);
        expect(supabase.storage.remove).not.toHaveBeenCalled();

        // The slow request completes after the user was told it failed.
        finishUpload({ data: { path: 'test/slow.jpg' }, error: null });
        await jest.advanceTimersByTimeAsync(0);

        expect(supabase.storage.remove).toHaveBeenCalledWith(['test/slow.jpg']);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('content type detection', () => {
    it('should detect JPEG content type', async () => {
      const mockUpload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.upload = mockUpload;
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.jpg' },
      });

      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      await storageService.uploadFile('file://test.jpg', {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
      });

      // Check that upload was called with correct content type
      expect(mockUpload).toHaveBeenCalledWith(
        'test/file.jpg',
        expect.any(ArrayBuffer),
        expect.objectContaining({
          contentType: 'image/jpeg',
        })
      );
    });

    it('should detect PNG content type', async () => {
      const mockUpload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.upload = mockUpload;
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.png' },
      });

      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      await storageService.uploadFile('file://test.png', {
        bucket: 'test-bucket',
        path: 'test/file.png',
      });

      expect(mockUpload).toHaveBeenCalledWith(
        'test/file.png',
        expect.any(ArrayBuffer),
        expect.objectContaining({
          contentType: 'image/png',
        })
      );
    });

    it('adds a MIME-derived extension to extensionless uploaded filenames', async () => {
      supabase.storage.upload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.getPublicUrl = jest.fn().mockImplementation((path: string) => ({
        data: { publicUrl: `https://example.com/${path}` },
      }));
      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      const [result] = await storageService.uploadFiles(['file://media-123'], {
        bucket: 'attachments',
        path: 'messages',
        fileNames: ['media-123'],
        contentTypes: ['image/jpeg'],
      });

      expect(result.url).toMatch(/\/messages\/\d+-0-media-123\.jpg$/);
      expect(getMediaKind(result.url)).toBe('image');
    });

    it('adds a MIME-derived extension to single-file upload paths', async () => {
      supabase.storage.upload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.getPublicUrl = jest.fn().mockImplementation((path: string) => ({
        data: { publicUrl: `https://example.com/${path}` },
      }));
      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      const result = await storageService.uploadFile('file://media-123', {
        bucket: 'attachments',
        path: 'messages/media-123',
        contentType: 'image/jpeg',
      });

      expect(result.url).toBe('https://example.com/messages/media-123.jpg');
      expect(getMediaKind(result.url)).toBe('image');
    });

    it('does not duplicate an existing filename extension', async () => {
      supabase.storage.upload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.getPublicUrl = jest.fn().mockImplementation((path: string) => ({
        data: { publicUrl: `https://example.com/${path}` },
      }));
      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      const [result] = await storageService.uploadFiles(['file://photo.jpg'], {
        bucket: 'attachments',
        path: 'messages',
        fileNames: ['photo.jpg'],
        contentTypes: ['image/jpeg'],
      });

      expect(result.url).toMatch(/\/messages\/\d+-0-photo\.jpg$/);
    });
  });

  describe('utility methods', () => {
    it('should check if Supabase is available', () => {
      expect(storageService.isSupabaseAvailable()).toBe(true);
    });

    it('should get public URL', () => {
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.jpg' },
      });

      const url = storageService.getPublicUrl('test-bucket', 'test/file.jpg');
      expect(url).toBe('https://example.com/file.jpg');
    });

    it('should delete file', async () => {
      supabase.storage.remove = jest.fn().mockResolvedValue({ error: null });

      const result = await storageService.deleteFile('test-bucket', 'test/file.jpg');
      expect(result).toBe(true);
      expect(supabase.storage.remove).toHaveBeenCalledWith(['test/file.jpg']);
    });
  });

  describe('CDN URL transformation', () => {
    const originalCdnUrl = process.env.EXPO_PUBLIC_CDN_URL;
    const originalSupabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;

    afterEach(() => {
      // Restore original env vars after each test
      process.env.EXPO_PUBLIC_CDN_URL = originalCdnUrl;
      process.env.EXPO_PUBLIC_SUPABASE_URL = originalSupabaseUrl;
    });

    it('should return Supabase URL unchanged when CDN is not configured', () => {
      process.env.EXPO_PUBLIC_CDN_URL = '';
      process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abc123.supabase.co';

      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://abc123.supabase.co/storage/v1/object/public/avatars/user.jpg' },
      });

      const url = storageService.getPublicUrl('avatars', 'user.jpg');
      expect(url).toBe('https://abc123.supabase.co/storage/v1/object/public/avatars/user.jpg');
    });

    it('should rewrite Supabase storage URL to CDN URL when CDN is configured', () => {
      process.env.EXPO_PUBLIC_CDN_URL = 'https://cdn.example.com';
      process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abc123.supabase.co';

      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://abc123.supabase.co/storage/v1/object/public/avatars/user.jpg' },
      });

      const url = storageService.getPublicUrl('avatars', 'user.jpg');
      expect(url).toBe('https://cdn.example.com/storage/v1/object/public/avatars/user.jpg');
    });

    it('should not transform URL when it does not start with the Supabase URL', () => {
      process.env.EXPO_PUBLIC_CDN_URL = 'https://cdn.example.com';
      process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abc123.supabase.co';

      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://other-host.com/storage/file.jpg' },
      });

      const url = storageService.getPublicUrl('attachments', 'file.jpg');
      expect(url).toBe('https://other-host.com/storage/file.jpg');
    });

    it('should upload and return CDN URL when CDN is configured (server upload)', async () => {
      process.env.EXPO_PUBLIC_CDN_URL = 'https://cdn.example.com';
      process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abc123.supabase.co';

      const mockUpload = jest.fn().mockResolvedValue({ data: {}, error: null });
      supabase.storage.upload = mockUpload;
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://abc123.supabase.co/storage/v1/object/public/test-bucket/test/file.jpg' },
      });

      global.fetch = jest.fn().mockResolvedValue({
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(1024)),
      });

      const result = await storageService.uploadFile('file://test.jpg', {
        bucket: 'test-bucket',
        path: 'test/file.jpg',
      });

      expect(result.success).toBe(true);
      expect(result.url).toBe('https://cdn.example.com/storage/v1/object/public/test-bucket/test/file.jpg');
    });
    it('should strip trailing slashes from CDN URL before replacing origin', () => {
      process.env.EXPO_PUBLIC_CDN_URL = 'https://cdn.example.com/';
      process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abc123.supabase.co';

      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: 'https://abc123.supabase.co/storage/v1/object/public/avatars/user.jpg' },
      });

      const url = storageService.getPublicUrl('avatars', 'user.jpg');
      // Must not produce double slashes
      expect(url).toBe('https://cdn.example.com/storage/v1/object/public/avatars/user.jpg');
      expect(url).not.toContain('//storage');
    });

    it('should replace only the origin and not later occurrences of the Supabase host', () => {
      process.env.EXPO_PUBLIC_CDN_URL = 'https://cdn.example.com';
      process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abc123.supabase.co';

      // Filename that happens to contain the Supabase host string
      const tricky = 'https://abc123.supabase.co/storage/v1/object/public/files/abc123.supabase.co-backup.jpg';
      supabase.storage.getPublicUrl = jest.fn().mockReturnValue({
        data: { publicUrl: tricky },
      });

      const url = storageService.getPublicUrl('files', 'abc123.supabase.co-backup.jpg');
      // Origin replaced, but the filename part must remain intact
      expect(url).toMatch(/^https:\/\/cdn\.example\.com\//);
      expect(url).toContain('abc123.supabase.co-backup.jpg');
    });
  });
});
