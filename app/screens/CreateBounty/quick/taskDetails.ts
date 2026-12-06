import type { BountyDraft } from 'app/hooks/useBountyDraft';
import { validateDescription } from '../../../../lib/utils/bounty-validation';
import { findTaskTemplateByTitle, TASK_TEMPLATES } from './taskTemplates';

/**
 * Where the step-1 details ("What exactly, and when?") came from.
 *
 * - `template_example`: still exactly a template's example text (trimmed).
 *   Next is disabled in this state, so it never reaches a published bounty.
 * - `template_edited`: a template wrote its example in and the poster changed
 *   it (any change, including clearing it and typing their own).
 * - `typed`: no example was ever written in; the poster typed it all.
 */
export type DetailsSource = 'typed' | 'template_example' | 'template_edited';

type DetailDraft = Pick<BountyDraft, 'title' | 'description' | 'detailExampleId'>;

export const UNEDITED_EXAMPLE_ERROR = 'Change the example to your task';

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

/**
 * Whether the 20-letter minimum applies. It does not once the poster has
 * edited a template's example under a template title: any edit counts as
 * theirs. A typed title keeps the minimum, even over edited example text.
 */
export function detailNeedsMinLength(draft: Partial<DetailDraft>): boolean {
  return !(draft.detailExampleId && findTaskTemplateByTitle(draft.title));
}

/**
 * The step-1 gate on the details, shared by StepTask's Next button,
 * post_step_abandoned's incomplete_fields and resumeStepForDraft.
 *
 * Contact details are checked separately (validateContactInfo).
 *
 * Server: trg_bounties_enforce_posting_quality refuses in-person bounties
 * with under 20 characters of description when
 * posting_policy_config.require_in_person_description is true. It is off in
 * production. Turning it on would refuse the short edited examples this
 * allows, after the poster has already chosen a location and a price.
 */
export function validateTaskDetail(draft: Partial<DetailDraft>): string | null {
  const detail = draft.description || '';
  if (!detail.trim()) return validateDescription(detail);
  if (isTemplateExample(detail)) return UNEDITED_EXAMPLE_ERROR;
  if (!detailNeedsMinLength(draft)) return null;
  return validateDescription(detail);
}
