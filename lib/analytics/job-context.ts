/**
 * Job context for analytics (#1147).
 *
 * `bounties.category` is only set when a poster taps a task template: the
 * composer has no category picker. So 74% of real jobs posted in December
 * 2026 had no category or "other" (prod, 25 of 34), and PostHog could not say
 * what people ask for.
 *
 * This derives, for the `bounty_published` event only, what kind of job it is
 * from the words of its title and details, plus structural facts about the
 * listing. It never changes the stored category (the feed's category filters
 * read that), and it sends no free text: only fixed labels, counts and
 * buckets.
 */
import type { BountyDraft } from '../../app/hooks/useBountyDraft';

export type JobKind =
  | 'moving'
  | 'cleaning'
  | 'yard'
  | 'assembly'
  | 'handyman'
  | 'delivery'
  | 'pet_care'
  | 'tech'
  | 'design'
  | 'writing'
  | 'tutoring'
  | 'other';

/** The stored-category vocabulary (lib/constants/bounty-categories.ts). */
type Category = 'labor' | 'delivery' | 'design' | 'tech' | 'writing' | 'other';

// First match wins, so the more specific kinds come first ("move a TV" is
// moving, "mount a TV" is handyman, "deliver a couch" is delivery).
const KINDS: { kind: JobKind; words: RegExp }[] = [
  { kind: 'pet_care', words: /\b(dogs?|pupp(y|ies)|cats?|pets?|walk(ing)? my|feed my|litter|pet ?sit\w*)\b/ },
  { kind: 'delivery', words: /\b(deliver\w*|drop[- ]?off|pick[- ]?up|pickup|grocer(y|ies)|errands?|courier|return (a|my|the) package)\b/ },
  { kind: 'moving', words: /\b(mov(e|es|ed|ing|ers?)|haul\w*|dump|junk|couch|sofa|furniture|boxes|carry|load|unload|truck)\b/ },
  { kind: 'assembly', words: /\b(assembl\w*|ikea|put together|build (a|my|the) (desk|bed|shelf|table|crib))\b/ },
  { kind: 'yard', words: /\b(yard|lawn|mow\w*|rak(e|ing)|leaves|weed\w*|garden\w*|hedges?|trim(ming)? (the )?(trees?|bush(es)?)|snow|shovel\w*|gutters?)\b/ },
  { kind: 'cleaning', words: /\b(clean\w*|wash\w*|vacuum\w*|mop\w*|dust\w*|tidy|declutter\w*|laundry|dishes|organi[sz]\w*)\b/ },
  { kind: 'handyman', words: /\b(fix\w*|repair\w*|install\w*|mount\w*|paint\w*|plumb\w*|leak\w*|faucet|tap|drywall|caulk\w*|replace\w*|hang(ing)?|light ?fixtures?|handyman)\b/ },
  { kind: 'tech', words: /\b(computers?|laptops?|phones?|wi-?fi|routers?|printers?|websites?|apps?|software|cod(e|ing)|excel|spreadsheets?|tech|tv setup|smart home)\b/ },
  { kind: 'design', words: /\b(design\w*|logos?|flyers?|graphics?|illustrat\w*|photo ?edit\w*|canva|photoshop)\b/ },
  { kind: 'writing', words: /\b(write|writing|resumes?|cover letters?|essays?|edit(ing)? (my|a)|proofread\w*|copy ?writ\w*|translat\w*)\b/ },
  { kind: 'tutoring', words: /\b(tutor\w*|teach\w*|lessons?|homework|math|study|coach\w*)\b/ },
];

const KIND_CATEGORY: Record<JobKind, Category> = {
  moving: 'labor',
  cleaning: 'labor',
  yard: 'labor',
  assembly: 'labor',
  handyman: 'labor',
  delivery: 'delivery',
  pet_care: 'other',
  tech: 'tech',
  design: 'design',
  writing: 'writing',
  tutoring: 'other',
  other: 'other',
};

const STORED_CATEGORIES = new Set<string>(['labor', 'delivery', 'design', 'tech', 'writing']);

/** The kind of job, from its title first and then its details. */
export function inferJobKind(title: string | null | undefined, description?: string | null): JobKind {
  for (const text of [title, description]) {
    const t = (text ?? '').toLowerCase();
    if (!t.trim()) continue;
    const hit = KINDS.find(k => k.words.test(t));
    if (hit) return hit.kind;
  }
  return 'other';
}

function lengthBucket(n: number): '0' | '1-49' | '50-199' | '200+' {
  if (n <= 0) return '0';
  if (n < 50) return '1-49';
  if (n < 200) return '50-199';
  return '200+';
}

type JobContextDraft = Pick<
  BountyDraft,
  | 'title'
  | 'description'
  | 'category'
  | 'attachments'
  | 'scheduleType'
  | 'startDate'
  | 'latitude'
  | 'longitude'
  | 'zipCode'
  | 'workType'
  | 'requiresIdVerified'
  | 'trustTier'
>;

/** Properties for `bounty_published`. No free text leaves the device. */
export function jobContextProps(draft: JobContextDraft) {
  const kind = inferJobKind(draft.title, draft.description);
  const stored = (draft.category ?? '').trim().toLowerCase();
  const chosen = STORED_CATEGORIES.has(stored);
  const photos = (draft.attachments ?? []).length;
  const details = (draft.description ?? '').trim().length;
  return {
    /** 'chosen': a template set a real category; 'none': empty or "other". */
    category_source: chosen ? 'chosen' : 'none',
    /** The stored category when chosen, otherwise the one the words suggest. */
    category_effective: chosen ? stored : KIND_CATEGORY[kind],
    job_kind: kind,
    photo_count: photos,
    has_photos: photos > 0,
    details_length: lengthBucket(details),
    schedule_type: draft.scheduleType ?? 'unspecified',
    has_start_date: !!draft.startDate,
    has_exact_location:
      draft.workType !== 'online' && Number.isFinite(draft.latitude) && Number.isFinite(draft.longitude),
    has_zip: !!draft.zipCode?.trim(),
    requires_id_verified: !!draft.requiresIdVerified,
    trust_tier: draft.trustTier ?? 'standard',
  } as const;
}
