import * as DocumentPicker from 'expo-document-picker'
import * as ImagePicker from 'expo-image-picker'
import { useEffect, useRef, useState } from 'react'
import { ActionSheetIOS, Alert, Platform } from 'react-native'
import { storageService } from '../lib/services/storage-service'
import type { Attachment } from '../lib/types'
import { getFileInfo } from '../lib/utils/fs-utils'
import {
  isUploadMimeAllowed,
  UNSUPPORTED_FILE_MESSAGE,
  UNSUPPORTED_FILE_TITLE,
} from '../lib/utils/upload-file-types'

// Upload retry configuration
const MAX_UPLOAD_RETRIES = 3
const INITIAL_RETRY_DELAY_MS = 1000 // 1 second
const MAX_RETRY_DELAY_MS = 5000 // 5 seconds

export interface AttachmentUploadOptions {
  bucket?: string // Supabase storage bucket name
  /**
   * Folder within the bucket (e.g. 'bounties'). Null when the place it belongs
   * isn't known yet (privateMediaFolder): picking then says so instead of
   * uploading a file nobody could open.
   */
  folder?: string | null
  allowedTypes?: 'all' | 'images' | 'videos' | 'documents'
  maxSizeMB?: number
  allowsMultiple?: boolean
  /**
   * Aspect ratio [width, height] for the native image-picker crop UI (only
   * applies when picking a single image — allowsEditing is disabled for
   * multi-select). Omit to use the picker's default (freeform/square) crop.
   */
  aspect?: [number, number]
  /**
   * Reject uploads that only landed in the on-device AsyncStorage fallback.
   * On by default: everything picked here is shared with someone else (chat
   * attachments, proof of work, dispute evidence, avatars, banners, bounty
   * photos), and a local cache key is meaningless to them, so it's better
   * to fail loudly than to send a dead link. storage-service only falls back
   * when asked to (allowLocalFallback), so this is a second guard.
   */
  requireRemote?: boolean
  onUploaded?: (attachment: Attachment) => void
  onError?: (error: Error) => void
}

export interface AttachmentUploadState {
  isUploading: boolean
  isPicking: boolean
  /**
   * Stage marks from the storage client (0.1, 0.3, 0.5…), not bytes sent. Never
   * show it as a percentage; `filesDone` of `filesTotal` is real.
   */
  progress: number
  /** Files finished, of the batch being uploaded. */
  filesDone: number
  filesTotal: number
  error: string | null
  lastUploaded: Attachment | null
}

type PickSource = 'camera' | 'photos' | 'files'

type PickResult = {
  uri: string
  name: string
  mimeType?: string
  size?: number
}

/**
 * Unified hook for attachment uploads supporting camera, photo gallery, and file picker
 */
export function useAttachmentUpload(options: AttachmentUploadOptions = {}) {
  const {
    bucket = 'attachments',
    folder = 'uploads',
    allowedTypes = 'all',
    maxSizeMB = 10,
    allowsMultiple = false,
    aspect,
    requireRemote = true,
    onUploaded,
    onError,
  } = options

  const [state, setState] = useState<AttachmentUploadState>({
    isUploading: false,
    isPicking: false,
    progress: 0,
    filesDone: 0,
    filesTotal: 0,
    error: null,
    lastUploaded: null,
  })

  const isMounted = useRef(true)

  useEffect(() => {
    isMounted.current = true
    return () => {
      isMounted.current = false
    }
  }, [])

  const maxSizeBytes = maxSizeMB * 1024 * 1024

  /**
   * Show picker options and handle the selected source
   */
  const pickAttachment = async (source?: PickSource) => {
    if (folder === null) {
      Alert.alert("Can't add a file yet", 'This is still loading. Please try again in a moment.')
      return null
    }
    try {
      if (isMounted.current) setState((s) => ({ ...s, isPicking: true, error: null }))

      // If source not specified, show picker dialog
      let selectedSource: PickSource | null | undefined = source
      if (!selectedSource) {
        selectedSource = await showSourcePicker(allowedTypes)
        if (!selectedSource) {
          if (isMounted.current) setState((s) => ({ ...s, isPicking: false }))
          return null
        }
      }

      let results: PickResult[] | null = null

      switch (selectedSource) {
        case 'camera':
          const camResult = await pickFromCamera()
          results = camResult ? [camResult] : null
          break
        case 'photos':
          results = await pickFromPhotos(allowsMultiple, aspect)
          break
        case 'files':
          results = await pickFromFiles(allowsMultiple)
          break
      }

      if (!results || results.length === 0) {
        if (isMounted.current) setState((s) => ({ ...s, isPicking: false }))
        return null
      }

      // Validate file sizes
      for (const result of results) {
        if (result.size && result.size > maxSizeBytes) {
          const error = new Error(`File "${result.name}" too large. Maximum size is ${maxSizeMB}MB`)
          if (isMounted.current) setState((s) => ({ ...s, isPicking: false, error: error.message }))
          onError?.(error)
          Alert.alert('File Too Large', `Maximum file size is ${maxSizeMB}MB`)
          return null
        }
      }

      // Validate file types before uploading: the buckets refuse anything
      // outside UPLOAD_ALLOWED_MIME_TYPES, and that refusal is final, so
      // uploading would only retry it and then blame the connection (#1291).
      const unsupported = results.find((result) => !isUploadMimeAllowed(result.mimeType))
      if (unsupported) {
        const error = new Error(`"${unsupported.name}" can't be sent. ${UNSUPPORTED_FILE_MESSAGE}`)
        if (isMounted.current) setState((s) => ({ ...s, isPicking: false, error: error.message }))
        onError?.(error)
        Alert.alert(UNSUPPORTED_FILE_TITLE, UNSUPPORTED_FILE_MESSAGE)
        return null
      }

      if (isMounted.current) setState((s) => ({ ...s, isPicking: false }))

      // Upload the attachments using the batch helper for concurrency
      const batchSize = results.length
      if (isMounted.current) setState((s) => ({ ...s, isUploading: true, progress: 0, filesDone: 0, filesTotal: batchSize }))

      try {
        const fileMetas = results.map((r) => r)

        const uploadedAttachments: Attachment[] = []
        // Failures from the batch path only — the per-file fallback path
        // reports and alerts inside uploadAttachment.
        const failures: Error[] = []
        // A bucket refused a file's type: say that, not "check your connection".
        let typeRefused = false

        // Prefer a batch upload helper if available on the storageService, otherwise
        // fall back to per-file uploads using the existing uploadAttachment helper.
        if (typeof (storageService as any).uploadFiles === 'function') {
          const fileUris = fileMetas.map((m) => m.uri)

          const uploadResults = await (storageService as any).uploadFiles(fileUris, {
            bucket,
            path: folder,
            // Hand the picker's own name and MIME type to the uploader: an
            // Android content:// URI carries neither, and without them the
            // object lands as application/octet-stream with no extension,
            // which stops it rendering as an image later.
            fileNames: fileMetas.map((m) => m.name),
            contentTypes: fileMetas.map((m) => m.mimeType),
            concurrency: allowsMultiple ? 3 : 1,
            // Real counts, unlike `progress`: files that went up, of the batch.
            onFileDone: (_index: number, res?: { success?: boolean }) => {
              if (res?.success && isMounted.current) setState((s) => ({ ...s, filesDone: s.filesDone + 1 }))
            },
            onAggregateProgress: (agg: number) => {
              if (isMounted.current) setState((s) => ({ ...s, progress: agg }))
            },
          })

          for (let i = 0; i < uploadResults.length; i++) {
            const res = uploadResults[i]
            const meta = fileMetas[i]
            if (res && res.success && res.url && requireRemote && res.fallbackToLocal) {
              const err = new Error(`"${meta.name}" could not be uploaded.`)
              failures.push(err)
              onError?.(err)
            } else if (res && res.success && res.url) {
              const timestamp = Date.now()
              const attachment: Attachment = {
                id: `att-${timestamp}-${i}`,
                name: meta.name || `file-${timestamp}`,
                uri: meta.uri,
                remoteUri: res.url,
                mimeType: meta.mimeType,
                size: meta.size,
                status: 'uploaded',
                progress: 1,
              }
              uploadedAttachments.push(attachment)
              onUploaded?.(attachment)
              if (isMounted.current) setState((s) => ({ ...s, lastUploaded: attachment }))
            } else {
              const errMsg = res?.error || 'Upload failed'
              const err = new Error(errMsg)
              if (res?.unsupportedType) typeRefused = true
              failures.push(err)
              onError?.(err)
            }
          }
        } else {
          // Fallback: upload each file using uploadAttachment (includes retry logic)
          for (let i = 0; i < fileMetas.length; i++) {
            const meta = fileMetas[i]
            try {
              const att = await uploadAttachment({ uri: meta.uri, name: meta.name, mimeType: meta.mimeType, size: meta.size })
              if (att) {
                uploadedAttachments.push(att)
                if (isMounted.current) setState((s) => ({ ...s, filesDone: s.filesDone + 1 }))
              }
            } catch (err) {
              const errorObj = err instanceof Error ? err : new Error('Upload failed')
              onError?.(errorObj)
            }
          }
        }

        if (isMounted.current) {
          setState((s) => ({
            ...s,
            isUploading: false,
            progress: 1,
            filesDone: 0,
            filesTotal: 0,
            // Keep whatever error the per-file path already recorded.
            error: failures[0]?.message ?? s.error,
          }))
        }

        // Previously a batch where every upload failed returned null with no
        // user-visible feedback, so tapping "attach" appeared to do nothing.
        if (failures.length > 0 && uploadedAttachments.length === 0) {
          if (typeRefused) {
            Alert.alert(UNSUPPORTED_FILE_TITLE, UNSUPPORTED_FILE_MESSAGE)
          } else {
            Alert.alert(
              'Upload Failed',
              `${failures[0].message}\n\nPlease check your connection and try again.`
            )
          }
        }

        return uploadedAttachments.length > 0 ? uploadedAttachments : null
      } catch (err) {
        const errorObj = err instanceof Error ? err : new Error('Batch upload failed')
        if (isMounted.current) setState((s) => ({ ...s, isUploading: false, progress: 0, filesDone: 0, filesTotal: 0, error: errorObj.message }))
        onError?.(errorObj)
        Alert.alert('Upload Failed', `${errorObj.message}\n\nPlease check your connection and try again.`)
        return null
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Failed to pick attachment')
      if (isMounted.current) setState((s) => ({ ...s, isPicking: false, isUploading: false, error: err.message }))
      onError?.(err)
      return null
    }
  }

  /**
   * Upload attachment to storage with retry logic
   */
  const uploadAttachment = async (file: {
    uri: string
    name: string
    mimeType?: string
    size?: number
  }): Promise<Attachment | null> => {
    let lastError: Error | null = null
    let typeRefused = false

    for (let attempt = 1; attempt <= MAX_UPLOAD_RETRIES; attempt++) {
      try {
        if (isMounted.current) setState((s) => ({
          ...s,
          isUploading: true,
          progress: 0,
          error: null
        }))

        const timestamp = Date.now()
        const fileName = file.name || `attachment-${timestamp}`
        const filePath = `${folder}/${timestamp}-${fileName}`

        const uploadResult = await storageService.uploadFile(file.uri, {
          bucket,
          path: filePath,
          contentType: file.mimeType,
          onProgress: (progress) => {
            if (isMounted.current) setState((s) => ({ ...s, progress }))
          },
        })

        if (!uploadResult.success) {
          if (uploadResult.unsupportedType) {
            // Final answer about the file: no retry, and no connection advice.
            typeRefused = true
            lastError = new Error(uploadResult.error || UNSUPPORTED_FILE_MESSAGE)
            break
          }
          throw new Error(uploadResult.error || 'Upload failed')
        }

        if (requireRemote && uploadResult.fallbackToLocal) {
          throw new Error(`"${fileName}" could not be uploaded.`)
        }

        const attachment: Attachment = {
          id: `att-${timestamp}`,
          name: fileName,
          uri: file.uri, // Keep local URI for immediate display
          remoteUri: uploadResult.url,
          mimeType: file.mimeType,
          size: file.size,
          status: 'uploaded',
          progress: 1,
        }

        if (isMounted.current) setState((s) => ({
          ...s,
          isUploading: false,
          progress: 1,
          lastUploaded: attachment,
          error: null,
        }))

        onUploaded?.(attachment)

        return attachment
      } catch (error) {
        lastError = error instanceof Error ? error : new Error('Upload failed')

        // If this isn't the last attempt, wait before retrying with exponential backoff
        if (attempt < MAX_UPLOAD_RETRIES) {
          const delay = Math.min(INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt - 1), MAX_RETRY_DELAY_MS)
          await new Promise(resolve => setTimeout(resolve, delay))
        }
      }
    }

    // All retries failed
    const err = lastError || new Error('Upload failed after all retries')
    if (isMounted.current) setState((s) => ({
      ...s,
      isUploading: false,
      progress: 0,
      error: err.message,
    }))
    onError?.(err)
    if (typeRefused) {
      Alert.alert(UNSUPPORTED_FILE_TITLE, UNSUPPORTED_FILE_MESSAGE)
    } else {
      Alert.alert('Upload Failed', `${err.message}\n\nPlease check your connection and try again.`)
    }
    return null
  }

  /**
   * Clear error message
   */
  const clearError = () => {
    if (isMounted.current) setState((s) => ({ ...s, error: null }))
  }

  /**
   * Reset state
   */
  const reset = () => {
    if (isMounted.current) setState({
      isUploading: false,
      isPicking: false,
      progress: 0,
      filesDone: 0,
      filesTotal: 0,
      error: null,
      lastUploaded: null,
    })
  }

  return {
    ...state,
    pickAttachment,
    clearError,
    reset,
  }
}

/**
 * Show native picker for selecting source (camera, photos, or files)
 */
async function showSourcePicker(allowedTypes: 'all' | 'images' | 'videos' | 'documents'): Promise<PickSource | null> {
  const options: string[] = []
  const sources: PickSource[] = []

  if (allowedTypes === 'all' || allowedTypes === 'images') {
    options.push('Take Photo')
    sources.push('camera')
    options.push('Choose from Photos')
    sources.push('photos')
  }

  if (allowedTypes === 'all' || allowedTypes === 'documents') {
    options.push('Choose File')
    sources.push('files')
  }

  options.push('Cancel')

  return new Promise((resolve) => {
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options,
          cancelButtonIndex: options.length - 1,
        },
        (buttonIndex) => {
          if (buttonIndex === options.length - 1) {
            resolve(null)
          } else {
            resolve(sources[buttonIndex])
          }
        }
      )
    } else {
      // On Android, show alert with buttons
      Alert.alert(
        'Add Attachment',
        'Choose a source',
        [
          ...sources.map((source, index) => ({
            text: options[index],
            onPress: () => resolve(source),
          })),
          {
            text: 'Cancel',
            style: 'cancel',
            onPress: () => resolve(null),
          },
        ],
        { cancelable: true, onDismiss: () => resolve(null) }
      )
    }
  })
}

/**
 * Pick from camera
 */
async function pickFromCamera(): Promise<{
  uri: string
  name: string
  mimeType?: string
  size?: number
} | null> {
  const permission = await ImagePicker.requestCameraPermissionsAsync()
  if (!permission.granted) {
    Alert.alert('Permission Required', 'Camera permission is required to take photos.')
    return null
  }

  const result = await ImagePicker.launchCameraAsync({
    mediaTypes: ['images'],
    allowsEditing: true,
    quality: 0.8,
  })

  if (result.canceled) {
    return null
  }

  const asset = result.assets?.[0]
  if (!asset) {
    return null
  }

  // Get file size if possible
  let size: number | undefined
  try {
    const info = await getFileInfo(asset.uri)
    if (info && info.exists && typeof info.size === 'number') {
      size = info.size
    }
  } catch (e) {
    console.error('Failed to get file size:', e)
  }

  return {
    uri: asset.uri,
    name: `photo-${Date.now()}.jpg`,
    mimeType: 'image/jpeg',
    size,
  }
}

/**
 * Pick from photo library
 */
async function pickFromPhotos(
  allowsMultiple: boolean = false,
  aspect?: [number, number]
): Promise<PickResult[] | null> {
  const permission = await ImagePicker.requestMediaLibraryPermissionsAsync()
  if (!permission.granted) {
    Alert.alert('Permission Required', 'Photo library permission is required.')
    return null
  }

  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ImagePicker.MediaTypeOptions.All,
    allowsEditing: !allowsMultiple, // Disable editing if multiple selection is enabled
    allowsMultipleSelection: allowsMultiple,
    ...(aspect && !allowsMultiple ? { aspect } : {}),
    quality: 0.8,
  })

  if (result.canceled) {
    return null
  }

  const results: PickResult[] = []

  for (const asset of result.assets) {
    // Get file size if possible
    let size: number | undefined
    try {
      const info = await getFileInfo(asset.uri)
      if (info && info.exists && typeof info.size === 'number') {
        size = info.size
      }
    } catch (e) {
      console.error('Failed to get file size:', e)
    }

    // Type-safe extraction of fileName with fallback
    const fileName = ('fileName' in asset ? (asset as any).fileName : undefined) || `media-${Date.now()}`
    const mimeType = asset.mimeType || (asset.type === 'video' ? 'video/mp4' : 'image/jpeg')

    results.push({
      uri: asset.uri,
      name: fileName,
      mimeType,
      size,
    })
  }

  return results.length > 0 ? results : null
}

/**
 * Pick from file system
 */
async function pickFromFiles(allowsMultiple: boolean = false): Promise<PickResult[] | null> {
  const result = await DocumentPicker.getDocumentAsync({
    type: '*/*',
    copyToCacheDirectory: true,
    multiple: allowsMultiple,
  })

  if (result.canceled) {
    return null
  }

  return result.assets.map((asset) => ({
    uri: asset.uri,
    name: asset.name,
    mimeType: asset.mimeType,
    size: asset.size,
  }))
}
