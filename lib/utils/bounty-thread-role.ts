/**
 * Which side of a job's chat the viewer is on, when the link didn't say.
 *
 * Every in-app link to /tabs/bounty-thread/<id> passes ?role, but a pasted or
 * old link without it used to open the helper's side for everyone, the poster
 * included (Whole-Job Test rerun 2026-11-29). The role comes from the job:
 *   poster       → 'poster' (with the hired helper, if there is one)
 *   hired helper → 'hunter'
 *   applicant    → 'hunter'
 *   anyone else  → 'none'   (not a party: send them to the job itself)
 */
export type ThreadRoleParam = 'poster' | 'hunter';

export function parseThreadRole(raw: unknown): ThreadRoleParam | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value === 'poster' || value === 'hunter' ? value : null;
}

export function inferThreadRole(input: {
  viewerId: string | null | undefined;
  posterId: string | null | undefined;
  userId?: string | null | undefined;
  acceptedBy: string | null | undefined;
  /** The viewer has an offer on this job (any status). */
  hasApplication: boolean;
}): ThreadRoleParam | 'none' {
  const viewer = input.viewerId ? String(input.viewerId) : null;
  if (!viewer) return 'none';
  if ((input.posterId && String(input.posterId) === viewer) || (input.userId && String(input.userId) === viewer)) {
    return 'poster';
  }
  if (input.acceptedBy && String(input.acceptedBy) === viewer) return 'hunter';
  if (input.hasApplication) return 'hunter';
  return 'none';
}
