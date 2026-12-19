import { useCallback, useEffect, useRef, useState } from 'react';
import { knownMediaLink, mediaLink, privateMediaPath } from '../lib/services/private-media';

export interface MediaLink {
  /** What to draw. Null while a private file's link is being fetched, or with no url at all. */
  uri: string | null;
  loading: boolean;
  /**
   * Stays the same while the signed link changes every hour, so an image
   * cache doesn't download the photo again. Undefined for public links.
   */
  cacheKey: string | undefined;
  /**
   * Call when the file failed to load. Asks for a new link once and returns
   * true; returns false when there is nothing left to try.
   */
  retry: () => boolean;
}

type Loaded = { url: string; uri: string };

/**
 * A link to show for a stored media url. Public and local urls come back on
 * the first render unchanged; private ones (chat photos, dispute evidence,
 * completion proof) are signed first. If signing fails, the stored link is
 * used as it is: it opens by itself for a week after the upload.
 */
export function useMediaLink(url: string | null | undefined): MediaLink {
  const path = privateMediaPath(url);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  // The url on screen, or null once this is unmounted.
  const currentUrl = useRef<string | null | undefined>(url);
  const retriedUrl = useRef<string | null>(null);

  const load = useCallback((target: string, fresh: boolean) => {
    const show = (uri: string) => {
      // A list can reuse this row for another photo while the link is on its way.
      if (currentUrl.current === target) setLoaded({ url: target, uri });
    };
    mediaLink(target, { fresh }).then(show, () => show(target));
  }, []);

  useEffect(() => {
    currentUrl.current = url;
    if (url && path) load(url, false);
    return () => {
      currentUrl.current = null;
    };
  }, [url, path, load]);

  const retry = useCallback(() => {
    const target = currentUrl.current;
    if (!target || !privateMediaPath(target) || retriedUrl.current === target) return false;
    retriedUrl.current = target;
    load(target, true);
    return true;
  }, [load]);

  let uri: string | null = null;
  if (url) uri = path ? (loaded?.url === url ? loaded.uri : knownMediaLink(url)) : url;
  return { uri, loading: Boolean(url) && uri === null, cacheKey: path ?? undefined, retry };
}
