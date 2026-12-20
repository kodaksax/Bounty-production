import type { BountyDraft } from 'app/hooks/useBountyDraft';
import { countQueryWords } from '../../../../lib/utils/search-post-fallback';
import { findTaskTemplateByTitle, TASK_TEMPLATES } from './taskTemplates';
import { chipWrittenDetail, findWhenChip } from './whenChips';

/**
 * Where the step-1 details ("What exactly, and when?") came from.
 *
 * - `template_example`: still exactly a template's example text (trimmed).
 *   Under that template's own title this passes Next and can be published
 *   as is (the template tap advances straight to step 2); bounty_published
 *   carries details_source so those posts stay countable.
 * - `template_edited`: a template wrote its example in and the poster changed
 *   it (any change, including clearing it and typing their own).
 * - `typed`: no example was ever written in; the poster typed it all.
 */
export type DetailsSource = 'typed' | 'template_example' | 'template_edited';

type DetailDraft = Pick<BountyDraft, 'title' | 'description' | 'detailExampleId' | 'whenChipId'>;

export const UNEDITED_EXAMPLE_ERROR = 'Change the example to your task';

/**
 * Words step 1 needs across the title and the details together (plan
 * 2026-12-17, option B). Replaced a 20-letter count on the details box alone:
 * posters typed their job into the title and never got past it.
 */
export const MIN_OWN_WORDS = 3;

export const FEW_WORDS_ERROR = 'Add a few words about what you need';

/**
 * Whether the details are, after trimming, exactly the example of the
 * template whose title the draft has: what a template tap wrote, untouched.
 * That counts as the poster's answer — the template is a starting point, not
 * a form to reconstruct. The same text under a typed or different template
 * title does not: it describes some other job.
 */
export function isOwnTemplateExample(draft: Partial<DetailDraft>): boolean {
  const template = findTaskTemplateByTitle(draft.title);
  return !!template && template.detailExample === (draft.description || '').trim();
}

/** Whether `detail` is, after trimming, one of the templates' example texts. */
export function isTemplateExample(detail: string | null | undefined): boolean {
  const trimmed = (detail || '').trim();
  if (!trimmed) return false;
  return TASK_TEMPLATES.some((t) => t.detailExample === trimmed);
}

export function detailsSourceFor(draft: Partial<DetailDraft>): DetailsSource {
  if (isTemplateExample(draft.description)) return 'template_example';
  return draft.detailExampleId ? 'template_edited' : 'typed';
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The details without what a time chip wrote: nothing when they are still
 * exactly the chip's sentence from the title ("Take trash out, today."),
 * otherwise the poster's text with the chip's phrase taken out. A time chip
 * answers "when", not "what", so its words don't count.
 */
function detailOwnText(draft: Partial<DetailDraft>): string {
  const detail = draft.description || '';
  const chip = findWhenChip(draft.whenChipId);
  if (!chip?.phrase) return detail;
  if (detail === chipWrittenDetail(draft.whenChipId, draft.title || '')) return '';
  return detail.replace(new RegExp(escapeRegExp(chip.phrase), 'gi'), ' ');
}

/** Words the poster wrote across the title and the details. */
export function ownWordCount(draft: Partial<DetailDraft>): number {
  return countQueryWords(draft.title) + countQueryWords(detailOwnText(draft));
}

/** How many more words step 1 needs; 0 once it has enough. */
export function wordsMissing(draft: Partial<DetailDraft>): number {
  return Math.max(0, MIN_OWN_WORDS - ownWordCount(draft));
}

/**
 * The step-1 content gate, shared by StepTask's Next button (and its
 * template-tap advance), post_step_abandoned's incomplete_fields and
 * resumeStepForDraft. Reported as the 'description' field.
 *
 * Passes once the title and the details together hold MIN_OWN_WORDS words
 * the poster wrote. The details may be empty: a title like "Fix my bike
 * chain" is enough, and the hint asks for details without requiring them.
 * A template's example under another template's or a typed title still
 * blocks: it describes a different job.
 *
 * Spam and scams are not this gate's job. The server's moderation scan
 * (moderation_scan_content) scores every new post and holds suspect ones for
 * review; the contact-detail check runs separately (validateContactInfo).
 *
 * Server: trg_bounties_enforce_posting_quality refuses in-person bounties
 * with under 20 characters of description when
 * posting_policy_config.require_in_person_description is true. It is off in
 * production and must stay off, or be rewritten to this rule, since this
 * gate allows posts with no description at all.
 */
export function validateTaskDetail(draft: Partial<DetailDraft>): string | null {
  const detail = draft.description || '';
  if (isTemplateExample(detail) && !isOwnTemplateExample(draft)) return UNEDITED_EXAMPLE_ERROR;
  return wordsMissing(draft) > 0 ? FEW_WORDS_ERROR : null;
}
