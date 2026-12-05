/**
 * "Job ›" in a job's chat goes back to the job page it came from instead of
 * stacking a second copy (Whole-Job Test rerun 2026-11-29: job page → chat →
 * Job › → another job page, then Back went to the chat).
 *
 * The chat lives in the `tabs` stack, which the root stack pushes on top of
 * the job page, so the job page is a root-stack route below the current one.
 * Expo Router's dismissTo can't be used for this: React Navigation's POP_TO
 * matches the route name only, so it would pop to a different job's page.
 *
 * The names are the ROOT stack's: a folder with its own _layout is one root
 * route named after the folder (app/postings/[bountyId]/_layout.tsx makes
 * "postings/[bountyId]", not ".../index"). job-page-route-names.test.ts reads
 * them from the real app/ tree, so a moved layout fails the test.
 */
export const JOB_PAGE_ROUTE = {
  poster: 'postings/[bountyId]',
  hunter: 'in-progress/[bountyId]/hunter',
} as const;

interface StackStateLike {
  index?: number;
  routes?: { name?: string; params?: Record<string, unknown> | object }[];
}

/**
 * How many root-stack routes to pop to land on this job's page, or null when
 * the nearest job page below isn't this job (then push, as before).
 */
export function jobPagePopCount(
  rootState: StackStateLike | null | undefined,
  target: { role: 'poster' | 'hunter'; bountyId: string }
): number | null {
  const routes = rootState?.routes;
  if (!routes || routes.length < 2) return null;
  const current = typeof rootState?.index === 'number' ? rootState.index : routes.length - 1;
  const name = JOB_PAGE_ROUTE[target.role];
  for (let i = current - 1; i >= 0; i--) {
    if (routes[i]?.name !== name) continue;
    // A layout route carries its dynamic segment itself, and the screen
    // inside it again under `params`; accept either.
    const params = routes[i].params as { bountyId?: unknown; params?: { bountyId?: unknown } } | undefined;
    const id = params?.bountyId ?? params?.params?.bountyId;
    return id != null && String(id) === String(target.bountyId) ? current - i : null;
  }
  return null;
}

/** React Navigation's stack pop, as StackActions.pop(count) builds it. */
export function popAction(count: number): { type: 'POP'; payload: { count: number } } {
  return { type: 'POP', payload: { count } };
}
