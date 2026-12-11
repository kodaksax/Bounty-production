/**
 * `completion_submissions.proof_items` for the admin console.
 *
 * The column is jsonb and holds several shapes: a JSON string (what the app
 * wrote until the OPS-03 fix, and what every older row still is), an array, a
 * `{ items: [...] }` wrapper, or a single item object.
 */
import { isRemoteProofUrl } from '../utils/work-submission';

export interface AdminProofItem {
  label: string;
  /** Set only for an address the operator can actually open. */
  url?: string;
  notUploaded?: boolean;
}

const UNREADABLE: AdminProofItem = { label: "Couldn't read this proof" };

/** Null means there is something stored here that can't be understood. */
function toList(raw: unknown, depth = 0): unknown[] | null {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return [];
    // A bare address or file name is a single item; anything else is JSON.
    if (depth > 0 || !/^["[{]/.test(text)) return [text];
    try {
      return toList(JSON.parse(text), depth + 1);
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if ('items' in obj) return toList(obj.items, depth + 1);
    return Object.keys(obj).length > 0 ? [obj] : [];
  }
  return null;
}

function toItem(item: unknown, index: number): AdminProofItem {
  const fallback = `Attachment ${index + 1}`;

  if (typeof item === 'string') {
    if (isRemoteProofUrl(item)) return { label: item, url: item };
    return { label: item.split('/').pop() || fallback, notUploaded: true };
  }
  if (!item || typeof item !== 'object') return UNREADABLE;

  const obj = item as Record<string, unknown>;
  // `uri` is usually the path on the helper's device even after an upload, so
  // it only counts when it is itself a web address.
  const url = [obj.url, obj.remoteUri, obj.uri].find(isRemoteProofUrl) as string | undefined;
  const label =
    (typeof obj.name === 'string' && obj.name) ||
    (typeof obj.type === 'string' && obj.type) ||
    url ||
    fallback;
  return url ? { label, url } : { label, notUploaded: true };
}

export function normalizeProofItems(raw: unknown): AdminProofItem[] {
  const list = toList(raw);
  return list === null ? [UNREADABLE] : list.map(toItem);
}
