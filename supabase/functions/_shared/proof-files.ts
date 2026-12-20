// The photos and files on a completion submission, as links the website can
// open.
//
// Proof sent before the private bucket is a public link and passes through.
// Proof since then is in `private-media`, where a link has to be signed. The
// app signs as the person looking, so the database decides; the website has no
// storage session, so this function signs with the service role, which can open
// anything. proof_items is written by the helper, so a link in it is a claim,
// not a permission: only files in this job's folder for this helper are
// signed (proofs/<bounty id>/<helper id>/...). Without that, a submission
// could name any private file and have it opened.

export interface ProofFile {
  name: string
  type: 'image' | 'file'
  url: string
}

export interface SubmissionProof {
  bounty_id: string
  hunter_id: string | null
  proof_items: unknown
}

const PRIVATE_BUCKET = 'private-media'
const LINK_SECONDS = 60 * 60

function storageRoot(supabaseUrl: string): string {
  return `${supabaseUrl.replace(/\/+$/, '')}/storage/v1/object/`
}

/** Older rows hold a JSON string, newer ones an array. Anything else is no proof. */
function proofList(raw: unknown): Record<string, unknown>[] {
  let items: unknown = raw
  if (typeof raw === 'string') {
    try {
      items = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(items)) return []
  return items.filter((i): i is Record<string, unknown> => !!i && typeof i === 'object')
}

/** The path of a private proof file, only if it is this helper's on this job. */
export function ownPrivateProofPath(url: unknown, proof: SubmissionProof, supabaseUrl: string): string | null {
  if (typeof url !== 'string' || !proof.hunter_id) return null
  const root = storageRoot(supabaseUrl)
  const prefix = [`${root}sign/${PRIVATE_BUCKET}/`, `${root}authenticated/${PRIVATE_BUCKET}/`].find((p) => url.startsWith(p))
  if (!prefix) return null
  let path: string
  try {
    path = decodeURIComponent(url.slice(prefix.length).split(/[?#]/)[0])
  } catch {
    return null
  }
  const folder = `proofs/${proof.bounty_id}/${proof.hunter_id}/`.toLowerCase()
  const file = path.slice(folder.length)
  return path.toLowerCase().startsWith(folder) && file !== '' && !file.includes('/') && !file.includes('..') ? path : null
}

const linksOf = (item: Record<string, unknown>) => [item.remoteUri, item.url]

interface Signer {
  from(bucket: string): {
    createSignedUrls(
      paths: string[],
      seconds: number
    ): Promise<{ data: { path: string | null; signedUrl: string | null; error: string | null }[] | null; error: unknown }>
  }
}

/** Signs every private file on these submissions in one call: path -> link. */
export async function signPrivateProof(
  storage: Signer,
  proofs: SubmissionProof[],
  supabaseUrl: string
): Promise<Map<string, string>> {
  const links = new Map<string, string>()
  const paths = new Set<string>()
  for (const proof of proofs) {
    for (const item of proofList(proof.proof_items)) {
      for (const url of linksOf(item)) {
        const path = ownPrivateProofPath(url, proof, supabaseUrl)
        if (path) paths.add(path)
      }
    }
  }
  if (paths.size === 0) return links
  const { data, error } = await storage.from(PRIVATE_BUCKET).createSignedUrls([...paths], LINK_SECONDS)
  if (error) {
    // The thread still loads; the photos are reported missing in the log.
    console.error('[proof-files] could not sign', paths.size, 'file(s)')
    return links
  }
  for (const row of data ?? []) if (row.path && row.signedUrl && !row.error) links.set(row.path, row.signedUrl)
  return links
}

/** The files on one submission. Anything without a link that opens is left out. */
export function proofFiles(proof: SubmissionProof, supabaseUrl: string, links: ReadonlyMap<string, string>): ProofFile[] {
  const publicPrefix = `${storageRoot(supabaseUrl)}public/`
  const out: ProofFile[] = []
  for (const item of proofList(proof.proof_items)) {
    let url: string | undefined
    for (const candidate of linksOf(item)) {
      // Device-local paths and other sites' links are dropped.
      if (typeof candidate === 'string' && candidate.startsWith(publicPrefix)) url = candidate
      else {
        const path = ownPrivateProofPath(candidate, proof, supabaseUrl)
        if (path) url = links.get(path)
      }
      if (url) break
    }
    if (!url) continue
    out.push({
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 200) : 'Attachment',
      type: item.type === 'image' ? 'image' : 'file',
      url,
    })
  }
  return out
}
