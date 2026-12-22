/**
 * File types the attachment buckets accept.
 *
 * `bounty-attachments`, `attachments` and `private-media` all refuse any MIME
 * type outside this list (`allowed_mime_types` in
 * supabase/migrations/20261216100000_attachment_buckets_uploader_only_listing.sql
 * and supabase/migrations/20261216110000_private_media_bucket.sql). The picker
 * offers every file on the device, so without checking first an XML file, a
 * contact card or a calendar invite went up, came back as "mime type text/xml
 * is not supported", was retried, and ended in "check your connection" (#1291).
 *
 * __tests__/unit/upload-file-types.test.ts compares this list with both
 * migrations, so a change to one fails until the other matches.
 */
export const UPLOAD_ALLOWED_MIME_TYPES: readonly string[] = [
  'image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png', 'image/apng',
  'image/gif', 'image/webp', 'image/avif', 'image/heic', 'image/heif',
  'image/heic-sequence', 'image/heif-sequence', 'image/bmp',
  'image/x-ms-bmp', 'image/tiff', 'image/x-adobe-dng',
  'video/*',
  'audio/*',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.apple.pages',
  'application/vnd.apple.numbers',
  'application/vnd.apple.keynote',
  'application/x-iwork-pages-sffpages',
  'application/x-iwork-numbers-sffnumbers',
  'application/x-iwork-keynote-sffkey',
  'application/rtf', 'text/rtf', 'text/plain', 'text/csv',
  'application/zip', 'application/x-zip-compressed',
  'application/octet-stream',
]

/** Title and body for the notice shown when a picked file can't be sent. */
export const UNSUPPORTED_FILE_TITLE = "This file can't be sent"
export const UNSUPPORTED_FILE_MESSAGE =
  'You can send photos, videos, audio, PDFs, documents, spreadsheets and presentations.'

/**
 * Whether the buckets accept this MIME type. An unknown type (undefined or
 * empty) passes: the uploader then names it from the file extension or sends
 * it as application/octet-stream, which the buckets accept.
 */
export function isUploadMimeAllowed(mimeType?: string | null): boolean {
  const type = mimeType?.split(';')[0].trim().toLowerCase()
  if (!type) return true
  return UPLOAD_ALLOWED_MIME_TYPES.some(allowed =>
    allowed.endsWith('/*') ? type.startsWith(allowed.slice(0, -1)) : allowed === type
  )
}

/**
 * Whether a storage error is the bucket refusing the file's type. That answer
 * never changes on a retry, and it isn't a connection problem.
 */
export function isUnsupportedFileTypeError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /mime type .* is not supported/i.test(message)
}
