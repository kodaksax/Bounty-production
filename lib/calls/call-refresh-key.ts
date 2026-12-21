/**
 * What about a job can change whether its two people may call each other: the
 * hire, the job closing, its money, a dispute. When this changes, the Call
 * button asks the server again. It decides nothing itself
 * (rpc_call_availability does). Pure.
 */
export function callRefreshKey(
  bounty: { status?: unknown; accepted_by?: unknown; updated_at?: unknown } | null | undefined,
  hasDispute: boolean
): string {
  if (!bounty) return '';
  // updated_at catches the other writes to the job's row.
  return [bounty.status, bounty.accepted_by, bounty.updated_at, hasDispute ? 'dispute' : ''].map((v) => String(v ?? '')).join('|');
}
