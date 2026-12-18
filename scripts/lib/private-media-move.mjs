/* scripts/lib/private-media-move.mjs
 *
 * Works out where each already-sent file goes in the private bucket. No
 * network and no database here, so every decision is unit-tested
 * (__tests__/unit/private-media-move.test.ts). The runner is
 * scripts/ops/move-private-media.mjs.
 */

export const PRIVATE_BUCKET = 'private-media';
const PUBLIC_LINK = /\/storage\/v1\/object\/public\/(bounty-attachments|attachments)\/([^?#]+)/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where a public link points, or null for anything else (already moved, on a phone, another site). */
export function publicSource(url) {
  const m = typeof url === 'string' ? PUBLIC_LINK.exec(url) : null;
  if (!m) return null;
  let path = m[2];
  try {
    path = decodeURIComponent(m[2]);
  } catch {
    /* keep the raw form */
  }
  return { bucket: m[1], path };
}

/** The new path, or the reason there is none. */
export function targetPath(kind, scopeId, uploaderId, sourcePath) {
  if (!UUID.test(scopeId ?? '')) return { skip: 'no conversation or job to file it under' };
  // Deleting an account empties these columns, and the path needs the person.
  if (!UUID.test(uploaderId ?? '')) return { skip: 'the person who uploaded it is gone' };
  const file = sourcePath.split('/').pop();
  if (!file) return { skip: 'no file name' };
  return { path: `${kind}/${scopeId.toLowerCase()}/${uploaderId.toLowerCase()}/${file}` };
}

function move(kind, scopeId, uploaderId, url) {
  const source = publicSource(url);
  if (!source) return null;
  return { url, source, ...targetPath(kind, scopeId, uploaderId, source.path) };
}

/** proof_items as a list, and how to write it back in the shape it was stored in. */
export function readProofItems(raw) {
  if (Array.isArray(raw)) return { items: raw, write: (items) => items };
  if (typeof raw === 'string') {
    try {
      const items = JSON.parse(raw);
      if (Array.isArray(items)) return { items, write: (next) => JSON.stringify(next) };
    } catch {
      /* not a list */
    }
  }
  return { items: [], write: () => raw };
}

/**
 * One entry per row that has something to move:
 *   { table, id, column, before, files: [{ url, source, path? , skip? }], after(links) }
 * `after` builds the new column value once every file has its new link.
 */
export function planMoves({ messages = [], evidence = [], submissions = [] }) {
  const plan = [];
  for (const m of messages) {
    for (const column of ['media_url', 'attachment_url']) {
      const file = move('messages', m.conversation_id, m.sender_id, m[column]);
      if (file) plan.push({ table: 'messages', id: m.id, column, before: m[column], files: [file], after: (links) => links.get(file.url) ?? m[column] });
    }
  }
  for (const e of evidence) {
    const file = move('disputes', e.bounty_id, e.uploaded_by, e.content);
    if (file) plan.push({ table: 'dispute_evidence', id: e.id, column: 'content', before: e.content, files: [file], after: (links) => links.get(file.url) ?? e.content });
  }
  for (const s of submissions) {
    const { items, write } = readProofItems(s.proof_items);
    const files = new Map();
    for (const item of items) {
      for (const url of [item?.url, item?.remoteUri]) {
        const file = move('proofs', s.bounty_id, s.hunter_id, url);
        if (file) files.set(url, file);
      }
    }
    if (files.size === 0) continue;
    const swap = (links, url) => (url && links.get(url)) || url;
    plan.push({
      table: 'completion_submissions',
      id: s.id,
      column: 'proof_items',
      before: s.proof_items,
      files: [...files.values()],
      after: (links) =>
        write(
          items.map((item) => {
            if (!item || typeof item !== 'object') return item;
            const next = { ...item };
            if ('url' in next) next.url = swap(links, next.url);
            if ('remoteUri' in next) next.remoteUri = swap(links, next.remoteUri);
            return next;
          })
        ),
    });
  }
  return plan;
}

/**
 * Public originals that can go: in a folder that only ever held private
 * things, not used by any row any more, and not a photo a poster agreed to
 * publish (bounty_proofs), which a public page still shows.
 */
export function removableOriginals({ objects, stillReferenced, published }) {
  const privateFolder = /^(messages\/|disputes\/|proofs\/|bounties\/[^/]+\/proofs\/)/;
  return objects.filter(
    (o) => o.bucket === 'bounty-attachments' && privateFolder.test(o.path) && !stillReferenced.has(`${o.bucket}/${o.path}`) && !published.has(o.path)
  );
}
