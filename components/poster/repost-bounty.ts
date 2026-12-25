/**
 * "Repost this bounty" on a finished job's summary (a job that was cancelled,
 * for example after its hunter backed out and the poster took the refund).
 *
 * It puts the old job's details into the composer's draft and opens the
 * composer, so the poster checks it and taps Post. Posting goes through the
 * composer as any new bounty does: the same posting rules, the same payment
 * choice, a brand-new listing for hunters to see. Nothing is charged here.
 *
 * The exact address isn't copied: the job row only holds the area label (the
 * street address is private), so the poster confirms it in the composer.
 *
 * An unfinished post is never overwritten without asking (the same "Replace
 * your unfinished post?" question Search's "Post this" asks).
 */
import { readBountyDraftInProgress, seedBountyDraft, type BountyDraft } from 'app/hooks/useBountyDraft';
import { askReplaceDraft, type DraftReplaceChoice } from '../search/post-from-search';

/** The fields of a bounty row the repost copies. */
export interface RepostableBounty {
  title: string;
  description?: string | null;
  amount?: number | string | null;
  is_for_honor?: boolean | null;
  location?: string | null;
  zip_code?: string | null;
  neighborhood?: string | null;
  work_type?: 'online' | 'in_person' | null;
  category?: string | null;
  timeline?: string | null;
  skills_required?: string | null;
  requirements_payload?: BountyDraft['requirements'];
  trust_tier?: BountyDraft['trustTier'] | null;
  requires_id_verified?: boolean | null;
}

export type RepostOutcome = 'started' | 'replaced' | 'kept' | 'dismissed';

/** The draft a repost starts from. */
export function draftFromBounty(bounty: RepostableBounty): Partial<BountyDraft> & { title: string } {
  const amount = Number(bounty.amount);
  const draft: Partial<BountyDraft> & { title: string } = {
    title: (bounty.title ?? '').trim(),
    description: bounty.description ?? '',
    amount: Number.isFinite(amount) && amount > 0 ? amount : 0,
    isForHonor: !!bounty.is_for_honor,
    workType: bounty.work_type === 'online' ? 'online' : 'in_person',
    location: bounty.location ?? '',
  };
  if (bounty.zip_code) draft.zipCode = bounty.zip_code;
  if (bounty.neighborhood) draft.neighborhood = bounty.neighborhood;
  if (bounty.category) draft.category = bounty.category;
  if (bounty.timeline) draft.timeline = bounty.timeline;
  if (bounty.skills_required) draft.skills = bounty.skills_required;
  if (bounty.requirements_payload) draft.requirements = bounty.requirements_payload;
  if (bounty.trust_tier) draft.trustTier = bounty.trust_tier;
  if (typeof bounty.requires_id_verified === 'boolean') draft.requiresIdVerified = bounty.requires_id_verified;
  return draft;
}

interface RepostDeps {
  /** Who finished the job being reposted, so the poster can tell them (#1317). */
  pastHelper?: BountyDraft['pastHelper'];
  askReplace?: (existingTitle: string, newTitle: string) => Promise<DraftReplaceChoice>;
  /** Called once the draft is in place; sends the poster to the composer. */
  openComposer: () => void;
}

export async function repostBounty(
  userId: string | undefined,
  bounty: RepostableBounty,
  { pastHelper, askReplace = askReplaceDraft, openComposer }: RepostDeps
): Promise<RepostOutcome> {
  const draft = draftFromBounty(bounty);
  if (pastHelper) draft.pastHelper = pastHelper;
  const existing = await readBountyDraftInProgress(userId);

  if (existing) {
    const choice = await askReplace(existing.title, draft.title);
    if (choice === 'dismiss') return 'dismissed';
    if (choice === 'keep') {
      openComposer();
      return 'kept';
    }
    await seedBountyDraft(userId, draft, { replaceExisting: true });
    openComposer();
    return 'replaced';
  }

  const seeded = await seedBountyDraft(userId, draft);
  // A draft appeared between the read and the write: ask rather than overwrite.
  if (!seeded) return repostBounty(userId, bounty, { pastHelper, askReplace, openComposer });
  openComposer();
  return 'started';
}
