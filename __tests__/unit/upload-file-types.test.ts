/**
 * #1291: the client's list of sendable file types has to match what the
 * attachment buckets accept, or a picked file is refused only after upload
 * (and was then retried and blamed on the connection).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  isUnsupportedFileTypeError,
  isUploadMimeAllowed,
  UPLOAD_ALLOWED_MIME_TYPES,
} from '../../lib/utils/upload-file-types';

const MIGRATIONS = [
  // bounty-attachments and attachments
  'supabase/migrations/20261216100000_attachment_buckets_uploader_only_listing.sql',
  // private-media
  'supabase/migrations/20261216110000_private_media_bucket.sql',
];

/** The quoted strings inside the ARRAY[...] that sets allowed_mime_types. */
function migrationMimeTypes(relativePath: string): string[] {
  const sql = readFileSync(join(__dirname, '..', '..', relativePath), 'utf8');
  const start = sql.search(/allowed_mime_types\s*=\s*ARRAY\[|'private-media',\s*false,\s*\d+,\s*ARRAY\[/);
  expect(start).toBeGreaterThanOrEqual(0);
  const open = sql.indexOf('[', start);
  const close = sql.indexOf(']', open);
  return [...sql.slice(open, close).matchAll(/'([^']+)'/g)].map(m => m[1]);
}

describe('UPLOAD_ALLOWED_MIME_TYPES', () => {
  it.each(MIGRATIONS)('matches the bucket allowlist in %s', migration => {
    expect([...UPLOAD_ALLOWED_MIME_TYPES].sort()).toEqual(migrationMimeTypes(migration).sort());
  });
});

describe('isUploadMimeAllowed', () => {
  it('accepts photos, video, audio and documents the buckets take', () => {
    for (const type of ['image/jpeg', 'image/heic', 'video/quicktime', 'audio/mpeg', 'application/pdf', 'text/plain']) {
      expect(isUploadMimeAllowed(type)).toBe(true);
    }
  });

  it('ignores case and parameters', () => {
    expect(isUploadMimeAllowed('Image/PNG')).toBe(true);
    expect(isUploadMimeAllowed('text/plain; charset=utf-8')).toBe(true);
  });

  it('refuses the type from the #1291 report and similar files', () => {
    for (const type of ['text/xml', 'application/xml', 'text/html', 'text/vcard', 'text/calendar', 'application/json']) {
      expect(isUploadMimeAllowed(type)).toBe(false);
    }
  });

  it('lets an unknown type through, since the uploader names it from the extension', () => {
    expect(isUploadMimeAllowed(undefined)).toBe(true);
    expect(isUploadMimeAllowed(null)).toBe(true);
    expect(isUploadMimeAllowed('')).toBe(true);
  });
});

describe('isUnsupportedFileTypeError', () => {
  it('recognises the storage refusal as it reached error tracking', () => {
    expect(
      isUnsupportedFileTypeError(new Error('Upload to Supabase failed: mime type text/xml is not supported'))
    ).toBe(true);
  });

  it('does not treat other failures as a type refusal', () => {
    expect(isUnsupportedFileTypeError(new Error('Upload to Supabase failed: Supabase upload timeout'))).toBe(false);
    expect(isUnsupportedFileTypeError(new Error('Network request failed'))).toBe(false);
    expect(isUnsupportedFileTypeError(undefined)).toBe(false);
  });
});
