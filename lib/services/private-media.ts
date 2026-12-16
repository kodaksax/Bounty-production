/**
 * Files only the people involved may open: chat photos, dispute evidence and
 * completion proof (supabase/migrations/20261216110000_private_media_bucket.sql).
 *
 * The bucket is private, so a file opens only through a signed link, and the
 * database decides who gets one. Two kinds of link are in play:
 *
 *   saved   Made once, at upload, and stored with the message, submission or
 *           evidence row. It opens by itself for a week, which is what lets
 *           app versions that predate this module show new photos. After that
 *           it is only a way to find the file again.
 *   viewing Made each time somebody looks, from the path inside the saved
 *           link. Lives an hour, in memory only.
 *
 * Every screen that shows one of these files must go through here (useMediaLink
 * or mediaLink): drawing a stored link directly works today and breaks in a
 * week. Links to public buckets pass straight through, so callers don't need
 * to know which kind they hold.
 */
import { supabase } from '../supabase';

export const PRIVATE_MEDIA_BUCKET = 'private-media';

export type PrivateMediaKind = 'messages' | 'disputes' | 'proofs';

export const SAVED_LINK_SECONDS = 7 * 24 * 60 * 60;
const VIEWING_LINK_SECONDS = 60 * 60;
/** Stop handing a link out this long before it runs out. */
const RENEW_BEFORE_MS = 5 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIVATE_LINK = new RegExp(`/storage/v1/object/(?:sign|authenticated)/${PRIVATE_MEDIA_BUCKET}/([^?#]+)`);

/**
 * The folder a file goes in, which is also who may open it: `scopeId` is the
 * conversation for messages, the bounty for disputes and proofs. Null when
 * either id is missing or not an id, in which case nothing can be uploaded.
 */
export function privateMediaFolder(
  kind: PrivateMediaKind,
  scopeId: string | null | undefined,
  uploaderId: string | null | undefined
): string | null {
  if (!scopeId || !uploaderId || !UUID.test(scopeId) || !UUID.test(uploaderId)) return null;
  return `${kind}/${scopeId.toLowerCase()}/${uploaderId.toLowerCase()}`;
}

/** The file's path in the private bucket, or null for any other link. */
export function privateMediaPath(url: string | null | undefined): string | null {
  const match = url ? PRIVATE_LINK.exec(url) : null;
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/**
 * The link to store for a file that was just uploaded. If signing fails the
 * upload still stands: the unsigned form is stored, which this module can
 * open and an older app version can't.
 */
export async function savedMediaLink(path: string): Promise<string> {
  const bucket = supabase.storage.from(PRIVATE_MEDIA_BUCKET);
  try {
    const { data, error } = await bucket.createSignedUrl(path, SAVED_LINK_SECONDS);
    if (!error && data?.signedUrl) return data.signedUrl;
    console.error('[PrivateMedia] Could not sign a new upload:', error?.message ?? 'no link returned');
  } catch (error) {
    console.error('[PrivateMedia] Could not sign a new upload:', error instanceof Error ? error.message : error);
  }
  return bucket.getPublicUrl(path).data.publicUrl.replace('/object/public/', '/object/authenticated/');
}

type Waiter = { resolve: (url: string) => void; reject: (error: unknown) => void };

const links = new Map<string, { url: string; expiresAt: number }>();
const waiting = new Map<string, Waiter[]>();

/** A thread full of photos asks for its links in one request, not one each. */
async function flush(): Promise<void> {
  const batch = new Map(waiting);
  waiting.clear();
  const paths = [...batch.keys()];
  try {
    const { data, error } = await supabase.storage
      .from(PRIVATE_MEDIA_BUCKET)
      .createSignedUrls(paths, VIEWING_LINK_SECONDS);
    if (error) throw error;
    const signed = new Map((data ?? []).map(row => [row.path, row]));
    for (const [path, waiters] of batch) {
      const row = signed.get(path);
      const url = row?.error ? null : row?.signedUrl;
      if (url) {
        links.set(path, { url, expiresAt: Date.now() + VIEWING_LINK_SECONDS * 1000 });
        waiters.forEach(w => w.resolve(url));
      } else {
        // One missing or forbidden file must not fail the others.
        const reason = new Error(row?.error ?? 'No link returned for this file');
        waiters.forEach(w => w.reject(reason));
      }
    }
  } catch (error) {
    for (const waiters of batch.values()) waiters.forEach(w => w.reject(error));
  }
}

/** A still-good viewing link for this url, without asking the server. */
export function knownMediaLink(url: string): string | null {
  const path = privateMediaPath(url);
  if (!path) return url;
  const known = links.get(path);
  return known && known.expiresAt - RENEW_BEFORE_MS > Date.now() ? known.url : null;
}

/**
 * A link that opens `url` right now. Public links come back unchanged.
 * `fresh` skips the remembered link, for when it was just refused. Rejects
 * when no link could be made; the saved one may still work, so fall back to
 * `url` rather than showing nothing.
 */
export function mediaLink(url: string, options: { fresh?: boolean } = {}): Promise<string> {
  const path = privateMediaPath(url);
  if (!path) return Promise.resolve(url);
  if (!options.fresh) {
    const known = knownMediaLink(url);
    if (known) return Promise.resolve(known);
  }
  return new Promise((resolve, reject) => {
    const waiters = waiting.get(path);
    if (waiters) {
      waiters.push({ resolve, reject });
      return;
    }
    waiting.set(path, [{ resolve, reject }]);
    // First one in: everything else asked for in this tick goes along.
    if (waiting.size === 1) void Promise.resolve().then(flush);
  });
}

/** Tests only: forget every remembered link. */
export function resetMediaLinks(): void {
  links.clear();
  waiting.clear();
}
