import AsyncStorage from '@react-native-async-storage/async-storage'
import { decode } from 'base64-arraybuffer'
import { supabase as supabaseClient } from '../supabase'
import { normalizeError } from '../utils/app-error'
import { cacheDirectory, copyTo, readAsBase64, writeBase64ToFile } from '../utils/fs-utils'
import { isUnsupportedFileTypeError, UNSUPPORTED_FILE_MESSAGE } from '../utils/upload-file-types'
import { reportError } from './monitoring'
import { PRIVATE_MEDIA_BUCKET, savedMediaLink } from './private-media'

const STORAGE_PREFIX = 'attachment-cache-'

const UPLOAD_FAILED = "We couldn't upload this file."
const UPLOAD_TIMEOUT_MESSAGE = 'Supabase upload timeout'

const MIME_TYPE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/bmp': '.bmp',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/x-m4v': '.m4v',
  'video/webm': '.webm',
  'video/x-msvideo': '.avi',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'text/plain': '.txt',
  'application/rtf': '.rtf',
}

function withMimeExtension(path: string, contentType?: string): string {
  const mimeType = contentType?.split(';')[0].trim().toLowerCase()
  const extension = mimeType ? MIME_TYPE_EXTENSIONS[mimeType] : undefined
  const filename = path.split('/').pop() || ''
  if (!extension || !filename || /\.[a-z0-9]{1,10}$/i.test(filename)) return path
  return `${path}${extension}`
}

// Use shared supabase client exported from lib/supabase.ts. That client is
// configured to persist auth and will include the user's access token when
// signed in. This ensures uploads are performed as the authenticated user and
// conform to RLS policies that allow authenticated uploads.

export interface UploadOptions {
  bucket: string
  path: string
  onProgress?: (progress: number) => void
  /**
   * Explicit MIME type. Pass this when the caller already knows the type (e.g.
   * from a picker) — content:// URIs and extension-less cache paths otherwise
   * fall back to application/octet-stream, which breaks image previews.
   */
  contentType?: string
  /**
   * Keep the file on this device when the remote upload fails, returning an
   * `attachment-cache-*` key with `fallbackToLocal: true`. Off by default: such
   * a key only opens on this device, so it must never be used for anything
   * another person sees (chat attachments, proof of work, dispute evidence,
   * avatars, banners, bounty photos). Without it a failed upload is a failure.
   */
  allowLocalFallback?: boolean
}

export interface UploadResult {
  success: boolean
  url?: string
  error?: string
  fallbackToLocal?: boolean
  /**
   * The bucket refused the file's type. Final: sending it again gets the same
   * answer, so callers should neither retry nor suggest the connection.
   */
  unsupportedType?: boolean
}

/**
 * Storage service backed by Supabase Storage. A file is only "uploaded" once
 * it is in the bucket; the on-device AsyncStorage copy is an explicit opt-in
 * (`allowLocalFallback`) for files that never leave the device.
 */
export const storageService = {
  /**
   * Upload a file to Supabase Storage.
   * @param fileUri - Local file URI (file://, content://, or data URI)
   * @param options - Upload options including bucket and path
   * @returns The link to store on success (signed, for the private bucket;
   *   see private-media.ts); `success: false` with user-facing
   *   copy in `error` when the file did not reach the bucket. Only with
   *   `allowLocalFallback` can it return a local cache key instead.
   */
  async uploadFile(fileUri: string, options: UploadOptions): Promise<UploadResult> {
    const { bucket, path, onProgress, contentType, allowLocalFallback = false } = options
    const uploadPath = withMimeExtension(path, contentType)

    try {
      // If Supabase is configured, try uploading there first
      if (supabaseClient) {
        return await this._uploadToSupabase(fileUri, bucket, uploadPath, onProgress, contentType)
      } else if (allowLocalFallback) {
        console.error('[StorageService] Supabase not configured, using AsyncStorage fallback')
        return await this._saveToAsyncStorage(fileUri, uploadPath)
      }
      throw new Error('Supabase storage is not configured')
    } catch (error) {
      // The person picked a kind of file the buckets don't take. That's an
      // answer about the file, not a failure of the app or the network, so it
      // isn't reported as an error and never falls back to a local copy.
      if (isUnsupportedFileTypeError(error)) {
        console.warn('[StorageService] File type refused by the bucket:', contentType)
        return { success: false, error: UNSUPPORTED_FILE_MESSAGE, unsupportedType: true }
      }
      const appError = normalizeError(error, {
        operation: 'storage.upload',
        workflow: 'storage',
        // upsert to the same path: sending it again is safe
        kind: 'write',
        idempotent: true,
        category: 'storage',
        userMessage: UPLOAD_FAILED,
        unknownOutcomeMessage: UPLOAD_FAILED,
        metadata: { bucket },
      })
      reportError(appError, { recovery: allowLocalFallback ? 'none' : 'retry_offered' })
      if (allowLocalFallback) {
        console.error('[StorageService] Upload failed, keeping a local copy:', error)
        return await this._saveToAsyncStorage(fileUri, uploadPath)
      }
      console.error('[StorageService] Upload failed:', error)
      return { success: false, error: appError.message }
    }
  },

  /**
   * Delete a file from storage
   * @param bucket - Storage bucket name
   * @param path - File path in the bucket
   */
  async deleteFile(bucket: string, path: string): Promise<boolean> {
    try {
      if (supabaseClient) {
        const { error } = await supabaseClient.storage.from(bucket).remove([path])
        if (error) throw error
        return true
      } else {
        // Delete from AsyncStorage
        if (AsyncStorage && typeof AsyncStorage.removeItem === 'function') {
          const cacheKey = STORAGE_PREFIX + path
          await AsyncStorage.removeItem(cacheKey)
        }
        return true
      }
    } catch (error) {
      console.error('[StorageService] Delete failed:', error)
      return false
    }
  },

  /**
   * Get public URL for a file in storage.
   * If EXPO_PUBLIC_CDN_URL is configured the Supabase storage origin is
   * replaced with the CDN origin so all asset URLs are served through the CDN.
   * @param bucket - Storage bucket name
   * @param path - File path in the bucket
   */
  getPublicUrl(bucket: string, path: string): string | null {
    if (!supabaseClient) {
      // Return AsyncStorage key as identifier
      return STORAGE_PREFIX + path
    }

    const { data } = supabaseClient.storage.from(bucket).getPublicUrl(path)
    const rawUrl = data.publicUrl

    // CDN config is provided via Expo public env vars and is resolved at build time.
    // Changing these environment variables after the app is built will not affect behavior.
    const cdnUrl: string = (process.env.EXPO_PUBLIC_CDN_URL ?? '').replace(/\/+$/, '')
    const supabaseUrl: string = process.env.EXPO_PUBLIC_SUPABASE_URL ?? ''

    if (cdnUrl && supabaseUrl && rawUrl.startsWith(supabaseUrl)) {
      try {
        const urlObj = new URL(rawUrl)
        const cdnUrlObj = new URL(cdnUrl)
        // Replace only the origin (protocol + host) so path/query remain unchanged
        urlObj.protocol = cdnUrlObj.protocol
        urlObj.host = cdnUrlObj.host
        return urlObj.toString()
      } catch (e) {
        // If URL parsing fails for any reason, fall back to the original Supabase URL
        return rawUrl
      }
    }

    return rawUrl
  },

  /**
   * Check if Supabase storage is available
   */
  isSupabaseAvailable(): boolean {
    return !!supabaseClient
  },

  /**
   * Private: Upload file to Supabase Storage
   */
  async _uploadToSupabase(
    fileUri: string,
    bucket: string,
    path: string,
    onProgress?: (progress: number) => void,
    contentTypeOverride?: string
  ): Promise<UploadResult> {
    if (!supabaseClient) {
      throw new Error('Supabase client not initialized')
    }

    onProgress?.(0.1)

    let contentType = contentTypeOverride || 'application/octet-stream'

    // Helper: Wraps a promise with a timeout to prevent indefinite hangs
    function withTimeout<T>(promise: Promise<T>, timeoutMs: number, errorMessage: string): Promise<T> {
      let timeoutId: ReturnType<typeof setTimeout> | null = null

      const timeoutPromise = new Promise<T>((_, reject) => {
        timeoutId = setTimeout(() => {
          timeoutId = null
          reject(new Error(errorMessage))
        }, timeoutMs)
      })

      const wrappedPromise = promise.finally(() => {
        if (timeoutId !== null) {
          clearTimeout(timeoutId)
          timeoutId = null
        }
      })

      return Promise.race([wrappedPromise, timeoutPromise])
    }

    // Helper: convert a URI to an ArrayBuffer for upload
    // OPTIMIZED: Use Promise.race with timeout to try multiple methods in parallel for faster conversion
    async function uriToArrayBuffer(uri: string): Promise<ArrayBuffer> {
      // Data URI case - handle directly
      if (uri.startsWith('data:')) {
        const matches = uri.match(/^data:([^;]+);base64,(.+)$/)
        if (!matches) throw new Error('Invalid data URI')
        // Set contentType from data URI
        contentType = matches[1]
        const base64Data = matches[2]
        return decode(base64Data)
      }

      // OPTIMIZATION: Try fetch and base64 methods in parallel with timeout protection
      // This eliminates sequential fallback delays and prevents indefinite hangs
      const methods = [
        // Method 1: Try fetch -> arrayBuffer (fastest if supported)
        withTimeout(
          (async () => {
            const res = await fetch(uri)
            if (typeof (res as any).arrayBuffer === 'function') {
              const ab = await (res as any).arrayBuffer()
              if (ab && (ab as ArrayBuffer).byteLength > 0) return ab as ArrayBuffer
            }
            throw new Error('arrayBuffer not available')
          })(),
          10000, // 10 second timeout
          'fetch->arrayBuffer timeout'
        ),
        
        // Method 2: Try fetch -> blob -> arrayBuffer (fallback for some RN versions)
        withTimeout(
          (async () => {
            const res = await fetch(uri)
            if (typeof (res as any).blob === 'function') {
              const blob = await (res as any).blob()
              if (blob && typeof (blob as any).arrayBuffer === 'function') {
                const ab = await (blob as any).arrayBuffer()
                if (ab && (ab as ArrayBuffer).byteLength > 0) return ab as ArrayBuffer
              }
            }
            throw new Error('blob->arrayBuffer not available')
          })(),
          10000, // 10 second timeout
          'fetch->blob->arrayBuffer timeout'
        ),
        
        // Method 3: Read as base64 and decode (slowest but most compatible)
        withTimeout(
          (async () => {
            const base64 = await readAsBase64(uri)
            return decode(base64)
          })(),
          15000, // 15 second timeout (slightly longer for slower method)
          'readAsBase64 timeout'
        ),
      ]

      // Race all methods - first successful one wins
      // Use Promise.any if available, otherwise use a polyfill that matches its semantics
      const promiseAny = <T>(promises: Promise<T>[]): Promise<T> => {
        // Native Promise.any (ES2021+) if available
        if (typeof Promise.any === 'function') {
          return Promise.any(promises)
        }

        // Polyfill: resolve on first fulfilled promise, reject only after all reject
        return new Promise<T>((resolve, reject) => {
          const total = promises.length
          if (total === 0) {
            // No promises to wait on
            reject(new Error('All promises were rejected'))
            return
          }

          let remaining = total
          const errors: any[] = new Array(total)

          promises.forEach((p, index) => {
            Promise.resolve(p).then(
              value => {
                // First fulfillment wins
                resolve(value)
              },
              err => {
                errors[index] = err
                remaining -= 1
                if (remaining === 0) {
                  // All promises rejected
                  reject(new Error(`All promises were rejected: ${errors.map(e => e?.message || 'Unknown').join(', ')}`))
                }
              }
            )
          })
        })
      }

      try {
        return await promiseAny(methods)
      } catch (e) {
        // All methods failed or timed out - try one more time with just base64
        console.error('[StorageService] All URI conversion methods failed, trying final base64 fallback:', e)
        try {
          const base64 = await withTimeout(
            readAsBase64(uri),
            20000, // 20 second final timeout
            'Final base64 read timeout'
          )
          return decode(base64)
        } catch (finalError) {
          console.error('[StorageService] Final base64 fallback also failed:', finalError)
          throw new Error(`Failed to convert URI to ArrayBuffer after all attempts: ${finalError instanceof Error ? finalError.message : 'Unknown error'}`)
        }
      }
    }

    // Detect content type from file extension for non-data URIs, unless the
    // caller already told us the type.
    if (!contentTypeOverride && !fileUri.startsWith('data:')) {
      const ext = fileUri.split('.').pop()?.toLowerCase()
      if (ext) {
        const mimeTypes: Record<string, string> = {
          jpg: 'image/jpeg',
          jpeg: 'image/jpeg',
          png: 'image/png',
          gif: 'image/gif',
          webp: 'image/webp',
          heic: 'image/heic',
          heif: 'image/heif',
          pdf: 'application/pdf',
          doc: 'application/msword',
          docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          mp4: 'video/mp4',
          mov: 'video/quicktime',
        }
        contentType = mimeTypes[ext] || contentType
      }
    }

    onProgress?.(0.3)

    let arrayBuffer: ArrayBuffer
    try {
      arrayBuffer = await uriToArrayBuffer(fileUri)
      // Update progress after successful conversion
      onProgress?.(0.5)
    } catch (conversionError) {
      console.error('[StorageService] URI conversion failed:', conversionError)
      throw new Error(`Failed to prepare file for upload: ${conversionError instanceof Error ? conversionError.message : 'Unknown error'}`)
    }

    // Upload to Supabase Storage (ArrayBuffer upload) with timeout protection
    const uploadRequest = supabaseClient.storage
      .from(bucket)
      .upload(path, arrayBuffer as any, {
        contentType,
        upsert: true,
      })
    try {
      const { error } = await withTimeout(
        uploadRequest,
        30000, // 30 second timeout for upload
        UPLOAD_TIMEOUT_MESSAGE
      )

      onProgress?.(0.9)

      if (error) {
        throw error
      }

      const url = bucket === PRIVATE_MEDIA_BUCKET ? await savedMediaLink(path) : this.getPublicUrl(bucket, path)
      if (!url) {
        throw new Error('Failed to get public URL')
      }

      onProgress?.(1.0)

      return {
        success: true,
        url,
      }
    } catch (uploadError) {
      console.error('[StorageService] Supabase upload failed:', uploadError)
      if (uploadError instanceof Error && uploadError.message === UPLOAD_TIMEOUT_MESSAGE) {
        // The caller is told this upload failed. If it was only slow it can
        // still land afterwards; remove it then, so the bucket isn't left
        // holding a file nothing points at. Every caller builds a new
        // timestamped path per attempt, so this never removes a retry's file.
        const client = supabaseClient
        uploadRequest
          .then(result => {
            if (!result?.error) {
              return client.storage.from(bucket).remove([path]).then(() => undefined)
            }
            return undefined
          })
          .catch(() => {})
      }
      throw new Error(`Upload to Supabase failed: ${uploadError instanceof Error ? uploadError.message : 'Unknown error'}`)
    }
  },

  /**
   * Private: Save file to AsyncStorage as fallback
   */
  async _saveToAsyncStorage(fileUri: string, path: string): Promise<UploadResult> {
    try {
      // Check if AsyncStorage is available and properly initialized
      if (!AsyncStorage || typeof AsyncStorage.setItem !== 'function') {
        throw new Error('AsyncStorage is not available or not properly initialized')
      }

      const cacheKey = STORAGE_PREFIX + path

      // Ensure a cache directory base
      const cacheDir = cacheDirectory || ''
      const filename = path.split('/').pop() || `cached-${Date.now()}`
      const dest = `${cacheDir}${filename}`

      // If input is a data URI, write its decoded base64 to a file in cache
      if (fileUri.startsWith('data:')) {
        const matches = fileUri.match(/^data:([^;]+);base64,(.+)$/)
        if (!matches) throw new Error('Invalid data URI')
        const base64 = matches[2]
        // write base64 to dest
        await writeBase64ToFile(dest, base64)
        await AsyncStorage.setItem(cacheKey, dest)
        return {
          success: true,
          url: cacheKey,
          fallbackToLocal: true,
        }
      }

      // For file:// or content:// URIs, copy into cache directory
      try {
        await copyTo(dest, fileUri)
        await AsyncStorage.setItem(cacheKey, dest)
        return {
          success: true,
          url: cacheKey,
          fallbackToLocal: true,
        }
      } catch (copyErr) {
        // If copy fails, try to read as base64 and write
        try {
          const base64 = await readAsBase64(fileUri)
          await writeBase64ToFile(dest, base64)
          await AsyncStorage.setItem(cacheKey, dest)
          return {
            success: true,
            url: cacheKey,
            fallbackToLocal: true,
          }
        } catch (e) {
          // Let error propagate to outer catch
          throw e
        }
      }
    } catch (error) {
      console.error('[StorageService] AsyncStorage save failed:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to save to AsyncStorage',
        fallbackToLocal: true,
      }
    }
  },

  /**
   * Retrieve a file from AsyncStorage
   */
  async getFromAsyncStorage(key: string): Promise<string | null> {
    try {
      if (!AsyncStorage || typeof AsyncStorage.getItem !== 'function') {
        console.error('[StorageService] AsyncStorage is not available')
        return null
      }
      return await AsyncStorage.getItem(key)
    } catch (error) {
      console.error('[StorageService] AsyncStorage get failed:', error)
      return null
    }
  },

  /**
   * Upload multiple files with a concurrency limit and aggregated progress.
   * - `fileUris` is an array of local URIs
   * - `options.path` is treated as a directory prefix; each file's basename is appended
   */
  async uploadFiles(
    fileUris: string[],
    options: UploadOptions & {
      concurrency?: number
      onFileProgress?: (index: number, progress: number) => void
      /** Called once per file when it has finished, whether it worked or not. */
      onFileDone?: (index: number, result: UploadResult) => void
      onAggregateProgress?: (progress: number) => void
      /** Original file names, parallel to `fileUris`. Falls back to the URI basename. */
      fileNames?: (string | undefined)[]
      /** MIME types, parallel to `fileUris`. Falls back to extension sniffing. */
      contentTypes?: (string | undefined)[]
    }
  ): Promise<UploadResult[]> {
    const {
      concurrency = 3,
      onFileProgress,
      onFileDone,
      onAggregateProgress,
      bucket,
      fileNames,
      contentTypes,
    } = options as any

    if (!Array.isArray(fileUris) || fileUris.length === 0) return []

    const results: UploadResult[] = new Array(fileUris.length)
    const progressByIndex: number[] = new Array(fileUris.length).fill(0)

    const updateAggregate = () => {
      const sum = progressByIndex.reduce((s, p) => s + (p || 0), 0)
      const agg = sum / fileUris.length
      onAggregateProgress?.(agg)
    }

    // Simple concurrency worker pool
    let nextIndex = 0

    const worker = async () => {
      while (true) {
        const i = nextIndex
        nextIndex += 1
        if (i >= fileUris.length) return

        const uri = fileUris[i]
        // Derive a unique object key. The basename alone collides across users
        // and sends (Android pickers hand back generic names like "image.jpg"),
        // which either clobbers someone else's file or fails outright against
        // buckets that grant INSERT but not UPDATE. Prefix with a timestamp and
        // the worker index, and strip characters Supabase Storage rejects.
        const rawName = (fileNames?.[i] || uri.split('?')[0].split('/').pop() || `file-${i}`)
          .replace(/[^A-Za-z0-9._-]/g, '_')
          .slice(-96)
        const filename = `${Date.now()}-${i}-${rawName}`
        const basePath = (options.path || '').replace(/\/$/, '')
        const filePath = basePath ? `${basePath}/${filename}` : filename

        try {
          const res = await this.uploadFile(uri, {
            bucket,
            path: filePath,
            contentType: contentTypes?.[i],
            onProgress: p => {
              progressByIndex[i] = p
              onFileProgress?.(i, p)
              updateAggregate()
            },
          })

          results[i] = res
        } catch (err) {
          results[i] = {
            success: false,
            error: err instanceof Error ? err.message : String(err),
          }
        }
        try {
          onFileDone?.(i, results[i])
        } catch {
          /* a UI callback must not fail an upload */
        }
      }
    }

    // Launch workers
    const workers: Promise<void>[] = []
    const actualConcurrency = Math.max(1, Math.min(concurrency, fileUris.length))
    for (let w = 0; w < actualConcurrency; w++) workers.push(worker())

    await Promise.all(workers)

    // Ensure final aggregate = 1.0 if all succeeded
    updateAggregate()

    return results
  },
}
