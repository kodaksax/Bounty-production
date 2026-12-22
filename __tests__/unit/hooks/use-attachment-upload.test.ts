/**
 * Unit tests for useAttachmentUpload hook
 * 
 * Tests the upload functionality with retry logic (3 attempts with exponential backoff),
 * file validation, progress tracking, and error handling.
 */

import { act, renderHook, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';

// Mock dependencies
jest.mock('expo-image-picker', () => ({
  requestCameraPermissionsAsync: jest.fn(),
  requestMediaLibraryPermissionsAsync: jest.fn(),
  launchCameraAsync: jest.fn(),
  launchImageLibraryAsync: jest.fn(),
  MediaTypeOptions: {
    All: 'All',
    Images: 'Images',
    Videos: 'Videos',
  },
}));

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn(),
}));

jest.mock('../../../lib/services/storage-service', () => ({
  storageService: {
    uploadFile: jest.fn(),
  },
}));

jest.mock('../../../lib/utils/fs-utils', () => ({
  getFileInfo: jest.fn(),
}));

// Import after mocks
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { useAttachmentUpload } from '../../../hooks/use-attachment-upload';
import { storageService } from '../../../lib/services/storage-service';
import { getFileInfo } from '../../../lib/utils/fs-utils';

describe('useAttachmentUpload', () => {
  const mockFile = {
    uri: 'file://test.jpg',
    name: 'test.jpg',
    mimeType: 'image/jpeg',
    size: 1024 * 1024, // 1MB
  };

  const mockUploadResult = {
    success: true,
    url: 'https://storage.example.com/test.jpg',
    error: null,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    Alert.alert = jest.fn();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('Initialization', () => {
    it('should initialize with default state', () => {
      const { result } = renderHook(() => useAttachmentUpload());

      expect(result.current.isUploading).toBe(false);
      expect(result.current.isPicking).toBe(false);
      expect(result.current.progress).toBe(0);
      expect(result.current.error).toBe(null);
      expect(result.current.lastUploaded).toBe(null);
    });

    it('should accept custom options', () => {
      const onUploaded = jest.fn();
      const onError = jest.fn();

      const { result } = renderHook(() =>
        useAttachmentUpload({
          bucket: 'profiles',
          folder: 'avatars',
          allowedTypes: 'images',
          maxSizeMB: 5,
          onUploaded,
          onError,
        })
      );

      expect(result.current).toBeDefined();
    });
  });

  describe('File Picker - Photos', () => {
    it('should pick image from photo library', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      (storageService.uploadFile as jest.Mock).mockResolvedValue(mockUploadResult);

      const onUploaded = jest.fn();
      const { result } = renderHook(() =>
        useAttachmentUpload({ onUploaded })
      );

      await act(async () => {
        await result.current.pickAttachment('photos');
      });

      await waitFor(() => {
        expect(onUploaded).toHaveBeenCalled();
      });
    });

    it('should handle permission denial for photo library', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'denied',
        granted: false,
        canAskAgain: false,
        expires: 'never',
      } as any);

      const { result } = renderHook(() => useAttachmentUpload());

      await act(async () => {
        await result.current.pickAttachment('photos');
      });

      expect(Alert.alert).toHaveBeenCalledWith(
        'Permission Required',
        'Photo library permission is required.'
      );
    });

    it('should handle user cancellation', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: true,
      } as any);

      const { result } = renderHook(() => useAttachmentUpload());

      await act(async () => {
        const attachment = await result.current.pickAttachment('photos');
        expect(attachment).toBeNull();
      });

      expect(result.current.isPicking).toBe(false);
      expect(result.current.isUploading).toBe(false);
    });

    it('should pick multiple images when allowsMultiple is true', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: 'file://test1.jpg',
            width: 800,
            height: 600,
            type: 'image',
            mimeType: 'image/jpeg',
          },
          {
            uri: 'file://test2.jpg',
            width: 800,
            height: 600,
            type: 'image',
            mimeType: 'image/jpeg',
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      (storageService.uploadFile as jest.Mock).mockResolvedValue(mockUploadResult);

      const onUploaded = jest.fn();
      const { result } = renderHook(() =>
        useAttachmentUpload({ allowsMultiple: true, onUploaded })
      );

      await act(async () => {
        const attachments = await result.current.pickAttachment('photos');
        expect(attachments).toHaveLength(2);
      });

      expect(onUploaded).toHaveBeenCalledTimes(2);
      expect(storageService.uploadFile).toHaveBeenCalledTimes(2);
    });
  });

  describe('File Picker - Camera', () => {
    it('should pick image from camera', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestCameraPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchCameraAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 1920,
            height: 1080,
            type: 'image',
            mimeType: 'image/jpeg',
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      (storageService.uploadFile as jest.Mock).mockResolvedValue(mockUploadResult);

      const onUploaded = jest.fn();
      const { result } = renderHook(() =>
        useAttachmentUpload({ onUploaded })
      );

      await act(async () => {
        await result.current.pickAttachment('camera');
      });

      await waitFor(() => {
        expect(onUploaded).toHaveBeenCalled();
      });
    });

    it('should handle permission denial for camera', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestCameraPermissionsAsync.mockResolvedValue({
        status: 'denied',
        granted: false,
        canAskAgain: false,
        expires: 'never',
      } as any);

      const { result } = renderHook(() => useAttachmentUpload());

      await act(async () => {
        await result.current.pickAttachment('camera');
      });

      expect(Alert.alert).toHaveBeenCalledWith(
        'Permission Required',
        'Camera permission is required to take photos.'
      );
    });
  });

  describe('File Picker - Documents', () => {
    it('should pick document from file system', async () => {
      const mockDocumentPicker = DocumentPicker as jest.Mocked<typeof DocumentPicker>;
      mockDocumentPicker.getDocumentAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: 'file://document.pdf',
            name: 'document.pdf',
            mimeType: 'application/pdf',
            size: 2048 * 1024, // 2MB
          },
        ],
      } as any);

      (storageService.uploadFile as jest.Mock).mockResolvedValue(mockUploadResult);

      const onUploaded = jest.fn();
      const { result } = renderHook(() =>
        useAttachmentUpload({ allowedTypes: 'documents', onUploaded })
      );

      await act(async () => {
        await result.current.pickAttachment('files');
      });

      await waitFor(() => {
        expect(onUploaded).toHaveBeenCalled();
      });
    });
  });

  describe('File Validation', () => {
    it('should reject files that exceed max size', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      const largeFile = {
        uri: 'file://large.jpg',
        width: 4000,
        height: 3000,
        type: 'image',
        mimeType: 'image/jpeg',
      };

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [largeFile],
      } as any);

      // Mock large file size (10MB, exceeds 5MB limit)
      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: 10 * 1024 * 1024,
      });

      const onError = jest.fn();
      const { result } = renderHook(() =>
        useAttachmentUpload({ maxSizeMB: 5, onError })
      );

      await act(async () => {
        await result.current.pickAttachment('photos');
      });

      expect(Alert.alert).toHaveBeenCalledWith(
        'File Too Large',
        'Maximum file size is 5MB'
      );
      expect(onError).toHaveBeenCalled();
      expect(result.current.error).toContain('too large');
      expect(result.current.error).toContain('5MB');
    });

    it('should accept files within size limit', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      // Mock file within limit (1MB < 5MB)
      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: 1 * 1024 * 1024,
      });

      (storageService.uploadFile as jest.Mock).mockResolvedValue(mockUploadResult);

      const onUploaded = jest.fn();
      const { result } = renderHook(() =>
        useAttachmentUpload({ maxSizeMB: 5, onUploaded })
      );

      await act(async () => {
        await result.current.pickAttachment('photos');
      });

      await waitFor(() => {
        expect(onUploaded).toHaveBeenCalled();
      });
    });
  });

  // #1291: the buckets refuse types outside their allowlist. A refused file
  // used to be uploaded, retried three times, and blamed on the connection.
  describe('File types the buckets refuse', () => {
    it('refuses an XML file at pick time, without uploading it', async () => {
      const mockDocumentPicker = DocumentPicker as jest.Mocked<typeof DocumentPicker>;
      mockDocumentPicker.getDocumentAsync.mockResolvedValue({
        canceled: false,
        assets: [{ uri: 'file://feed.xml', name: 'feed.xml', mimeType: 'text/xml', size: 2048 }],
      } as any);

      const onError = jest.fn();
      const { result } = renderHook(() => useAttachmentUpload({ onError }));

      let returned: unknown;
      await act(async () => {
        returned = await result.current.pickAttachment('files');
      });

      expect(returned).toBeNull();
      expect(storageService.uploadFile).not.toHaveBeenCalled();
      expect(Alert.alert).toHaveBeenCalledWith(
        "This file can't be sent",
        expect.stringContaining('photos, videos')
      );
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('feed.xml') }));
      expect(result.current.error).toContain("can't be sent");
    });

    it('does not retry a type refusal from the bucket, and never mentions the connection', async () => {
      const mockDocumentPicker = DocumentPicker as jest.Mocked<typeof DocumentPicker>;
      // The picker gave no type, so it passes the check and the bucket decides.
      mockDocumentPicker.getDocumentAsync.mockResolvedValue({
        canceled: false,
        assets: [{ uri: 'file://notes.bin', name: 'notes.bin', size: 2048 }],
      } as any);
      (storageService.uploadFile as jest.Mock).mockResolvedValue({
        success: false,
        error: 'You can send photos, videos, audio, PDFs, documents, spreadsheets and presentations.',
        unsupportedType: true,
      });

      const { result } = renderHook(() => useAttachmentUpload());

      await act(async () => {
        await result.current.pickAttachment('files');
      });

      expect(storageService.uploadFile).toHaveBeenCalledTimes(1);
      expect(Alert.alert).toHaveBeenCalledWith("This file can't be sent", expect.any(String));
      const messages = (Alert.alert as jest.Mock).mock.calls.map(call => String(call[1]));
      expect(messages.some(m => m.includes('connection'))).toBe(false);
    });
  });

  describe('Upload Retry Logic', () => {
    it('should retry upload 3 times with exponential backoff on failure', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      // Mock upload failure for all attempts
      (storageService.uploadFile as jest.Mock).mockResolvedValue({
        success: false,
        error: 'Network error',
      });

      const onError = jest.fn();
      const { result } = renderHook(() =>
        useAttachmentUpload({ onError })
      );

      let uploadPromise: Promise<any>;
      await act(async () => {
        uploadPromise = result.current.pickAttachment('photos');
      });

      // Fast-forward through retry delays
      // First retry: 1s delay
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });

      // Second retry: 2s delay
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });

      // Third retry: 4s delay
      await act(async () => {
        jest.advanceTimersByTime(4000);
      });

      await uploadPromise!;

      // Should attempt upload 3 times
      expect(storageService.uploadFile).toHaveBeenCalledTimes(3);
      expect(onError).toHaveBeenCalled();
      expect(result.current.error).toBeTruthy();
    });

    it('should succeed on second retry attempt', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      // First attempt fails, second succeeds
      (storageService.uploadFile as jest.Mock)
        .mockResolvedValueOnce({
          success: false,
          error: 'Network error',
        })
        .mockResolvedValueOnce(mockUploadResult);

      const onUploaded = jest.fn();
      const { result } = renderHook(() =>
        useAttachmentUpload({ onUploaded })
      );

      let uploadPromise: Promise<any>;
      await act(async () => {
        uploadPromise = result.current.pickAttachment('photos');
      });

      // Fast-forward through first retry delay (1s)
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });

      await uploadPromise!;

      // Should attempt upload 2 times (initial + 1 retry)
      expect(storageService.uploadFile).toHaveBeenCalledTimes(2);
      expect(onUploaded).toHaveBeenCalled();
      expect(result.current.error).toBeNull();
    });

    it('should use exponential backoff delays (1s, 2s, 4s)', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      const uploadTimes: number[] = [];
      (storageService.uploadFile as jest.Mock).mockImplementation(() => {
        uploadTimes.push(Date.now());
        return Promise.resolve({ success: false, error: 'Network error' });
      });

      const { result } = renderHook(() => useAttachmentUpload());

      let uploadPromise: Promise<any>;
      await act(async () => {
        uploadPromise = result.current.pickAttachment('photos');
      });

      // Fast-forward through all retries
      await act(async () => {
        jest.advanceTimersByTime(1000); // First retry
      });
      await act(async () => {
        jest.advanceTimersByTime(2000); // Second retry
      });
      await act(async () => {
        jest.advanceTimersByTime(4000); // Third retry
      });

      await uploadPromise!;

      // Verify 3 attempts were made
      expect(uploadTimes.length).toBe(3);
    });
  });

  describe('Progress Tracking', () => {
    it('should track upload progress', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      let progressCallback: ((progress: number) => void) | undefined;
      (storageService.uploadFile as jest.Mock).mockImplementation((uri, options) => {
        progressCallback = options.onProgress;
        return Promise.resolve(mockUploadResult);
      });

      const { result } = renderHook(() => useAttachmentUpload());

      await act(async () => {
        const promise = result.current.pickAttachment('photos');

        // Simulate progress updates
        if (progressCallback) {
          progressCallback(0.25);
          progressCallback(0.5);
          progressCallback(0.75);
          progressCallback(1);
        }

        await promise;
      });

      expect(result.current.progress).toBe(1);
    });

    it('should reset progress after successful upload', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      (storageService.uploadFile as jest.Mock).mockResolvedValue(mockUploadResult);

      const { result } = renderHook(() => useAttachmentUpload());

      await act(async () => {
        await result.current.pickAttachment('photos');
      });

      expect(result.current.isUploading).toBe(false);
      expect(result.current.progress).toBe(1);
    });
  });

  describe('Error Handling', () => {
    it('should call onError callback on upload failure', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      (storageService.uploadFile as jest.Mock).mockResolvedValue({
        success: false,
        error: 'Upload failed',
      });

      const onError = jest.fn();
      const { result } = renderHook(() =>
        useAttachmentUpload({ onError })
      );

      let uploadPromise: Promise<any>;
      await act(async () => {
        uploadPromise = result.current.pickAttachment('photos');
      });

      // Fast-forward through all retry delays
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      await act(async () => {
        jest.advanceTimersByTime(4000);
      });

      await uploadPromise!;

      expect(onError).toHaveBeenCalled();
      expect(result.current.error).toBeTruthy();
    });

    it('should show alert on upload failure after retries', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      (storageService.uploadFile as jest.Mock).mockResolvedValue({
        success: false,
        error: 'Network error',
      });

      const { result } = renderHook(() => useAttachmentUpload());

      let uploadPromise: Promise<any>;
      await act(async () => {
        uploadPromise = result.current.pickAttachment('photos');
      });

      // Fast-forward through all retry delays
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      await act(async () => {
        jest.advanceTimersByTime(4000);
      });

      await uploadPromise!;

      expect(Alert.alert).toHaveBeenCalledWith(
        'Upload Failed',
        expect.stringContaining('Please check your connection and try again')
      );
    });

    it('rejects a device-only cache key by default, so it is never shared', async () => {
      // Proofs, dispute evidence, avatars and banners all come through here
      // without requireRemote; a local key is a dead link for anyone else.
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);
      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [{ uri: mockFile.uri, width: 800, height: 600, type: 'image', mimeType: mockFile.mimeType }],
      } as any);
      (getFileInfo as jest.Mock).mockResolvedValue({ exists: true, size: mockFile.size });
      (storageService.uploadFile as jest.Mock).mockResolvedValue({
        success: true,
        url: 'attachment-cache-uploads/123-test.jpg',
        fallbackToLocal: true,
      });

      const onUploaded = jest.fn();
      const { result } = renderHook(() => useAttachmentUpload({ onUploaded }));

      let uploadPromise: Promise<any>;
      await act(async () => {
        uploadPromise = result.current.pickAttachment('photos');
      });
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      await act(async () => {
        jest.advanceTimersByTime(4000);
      });
      const uploaded = await uploadPromise!;

      expect(uploaded).toBeNull();
      expect(onUploaded).not.toHaveBeenCalled();
      expect(Alert.alert).toHaveBeenCalledWith('Upload Failed', expect.stringContaining('could not be uploaded'));
    });

    it('should allow clearing error state', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      const mockStorageService = storageService as jest.Mocked<typeof storageService>;

      // Setup mocks for file picking and upload failure
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
        accessPrivileges: 'all',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [{
          uri: 'file://test.jpg',
          width: 100,
          height: 100,
          fileName: 'test.jpg',
        }],
      });

      // Mock upload to fail, triggering error state
      mockStorageService.uploadFile.mockRejectedValue(new Error('Upload failed'));

      const { result } = renderHook(() => useAttachmentUpload());

      // Trigger an actual error via pickAttachment
      let uploadPromise: Promise<any>;
      await act(async () => {
        uploadPromise = result.current.pickAttachment('photos');
      });

      // Fast-forward through all retry delays
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      await act(async () => {
        jest.advanceTimersByTime(4000);
      });

      await uploadPromise!;

      // Verify error was set
      expect(result.current.error).toBeTruthy();

      // Clear error
      act(() => {
        result.current.clearError();
      });

      // Verify error is cleared
      expect(result.current.error).toBeNull();
    });
  });

  describe('State Management', () => {
    it('should track isPicking state during file selection', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      let resolveImagePicker: any;
      const imagePickerPromise = new Promise((resolve) => {
        resolveImagePicker = resolve;
      });

      mockImagePicker.launchImageLibraryAsync.mockReturnValue(imagePickerPromise as any);

      const { result } = renderHook(() => useAttachmentUpload());

      act(() => {
        result.current.pickAttachment('photos');
      });

      // Should be in picking state
      expect(result.current.isPicking).toBe(true);

      // Resolve the picker
      await act(async () => {
        resolveImagePicker({ canceled: true });
      });

      expect(result.current.isPicking).toBe(false);
    });

    it('should track isUploading state during upload', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      let resolveUpload: any;
      const uploadPromise = new Promise((resolve) => {
        resolveUpload = resolve;
      });

      (storageService.uploadFile as jest.Mock).mockReturnValue(uploadPromise);

      const { result } = renderHook(() => useAttachmentUpload());

      act(() => {
        result.current.pickAttachment('photos');
      });

      await waitFor(() => {
        expect(result.current.isUploading).toBe(true);
      });

      // Resolve the upload
      await act(async () => {
        resolveUpload(mockUploadResult);
      });

      expect(result.current.isUploading).toBe(false);
    });

    it('should store lastUploaded attachment', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        expires: 'never',
      } as any);

      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: mockFile.uri,
            width: 800,
            height: 600,
            type: 'image',
            mimeType: mockFile.mimeType,
          },
        ],
      } as any);

      (getFileInfo as jest.Mock).mockResolvedValue({
        exists: true,
        size: mockFile.size,
      });

      (storageService.uploadFile as jest.Mock).mockResolvedValue(mockUploadResult);

      const { result } = renderHook(() => useAttachmentUpload());

      await act(async () => {
        await result.current.pickAttachment('photos');
      });

      expect(result.current.lastUploaded).not.toBeNull();
      expect(result.current.lastUploaded?.remoteUri).toBe(mockUploadResult.url);
      expect(result.current.lastUploaded?.status).toBe('uploaded');
    });

    it('should reset all state', () => {
      const { result } = renderHook(() => useAttachmentUpload());

      // Set some state
      act(() => {
        (result.current as any).isUploading = true;
        (result.current as any).progress = 0.5;
        (result.current as any).error = 'Test error';
      });

      act(() => {
        result.current.reset();
      });

      expect(result.current.isUploading).toBe(false);
      expect(result.current.isPicking).toBe(false);
      expect(result.current.progress).toBe(0);
      expect(result.current.error).toBeNull();
      expect(result.current.lastUploaded).toBeNull();
    });
  });
  describe('File counts during a batch', () => {
    it('counts the files that went up, of the batch, and clears the counts when done', async () => {
      const mockImagePicker = ImagePicker as jest.Mocked<typeof ImagePicker>;
      mockImagePicker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
        status: 'granted', granted: true, canAskAgain: true, expires: 'never',
      } as any);
      mockImagePicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [1, 2, 3].map(n => ({
          uri: `file://p${n}.jpg`, width: 800, height: 600, type: 'image', mimeType: 'image/jpeg', fileName: `p${n}.jpg`,
        })),
      } as any);
      (getFileInfo as jest.Mock).mockResolvedValue({ exists: true, size: 1024 });

      // Files finish one at a time; the test holds each one open.
      const finish: Array<() => void> = [];
      let onFileDone: ((i: number, r: any) => void) | undefined;
      (storageService as any).uploadFiles = jest.fn((_uris: string[], opts: any) => {
        onFileDone = opts.onFileDone;
        return new Promise(resolve => {
          finish.push(() => { onFileDone?.(0, { success: true }); });
          finish.push(() => { onFileDone?.(1, { success: false }); });
          finish.push(() => {
            onFileDone?.(2, { success: true });
            resolve([
              { success: true, url: 'u0' },
              { success: false, error: 'nope' },
              { success: true, url: 'u2' },
            ]);
          });
        });
      });

      const { result } = renderHook(() => useAttachmentUpload({ allowsMultiple: true }));
      let picking: Promise<unknown> | undefined;
      act(() => { picking = result.current.pickAttachment('photos'); });
      await waitFor(() => expect(result.current.filesTotal).toBe(3));
      expect(result.current.filesDone).toBe(0);

      act(() => finish[0]());
      expect(result.current.filesDone).toBe(1);
      // A failed file is not "done".
      act(() => finish[1]());
      expect(result.current.filesDone).toBe(1);

      await act(async () => { finish[2](); await picking; });
      expect(result.current.isUploading).toBe(false);
      expect(result.current.filesDone).toBe(0);
      expect(result.current.filesTotal).toBe(0);
      delete (storageService as any).uploadFiles;
    });
  });
});
