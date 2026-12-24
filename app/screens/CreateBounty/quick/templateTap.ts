/**
 * What a tap on a step-1 template does to the draft.
 *
 * On 2026-12-23 a first-time poster typed their own title and details, tapped
 * a template row, and the tap replaced the title, set the price and moved on
 * to step 2 without saying so. The bounty went live as a different job from
 * the one its details described; they deleted it two minutes later, tried
 * again, and hit the same thing. So:
 *
 *   - a title the poster wrote is never replaced without asking
 *     ({@link replacesOwnTitle});
 *   - details that came from a time chip follow the new title, so they can't
 *     go on describing the old job;
 *   - details the poster wrote are kept, and if they were written for another
 *     job the tap stays on step 1 so they can be checked
 *     ({@link TemplateTapPlan.checkDetails}).
 *
 * Pure, so the rules can be tested without the screen.
 */
import type { BountyDraft } from 'app/hooks/useBountyDraft';
import { validateContactInfo, validateTitle } from '../../../../lib/utils/bounty-validation';
import { isTemplateExample, validateTaskDetail } from './taskDetails';
import { findTaskTemplateByTitle, type TaskTemplate } from './taskTemplates';
import { chipWrittenDetail } from './whenChips';

/**
 * Whether the draft holds a title the poster wrote: a complete one (a few
 * stray letters are not worth a question) that isn't a template's.
 */
export function replacesOwnTitle(draft: Pick<BountyDraft, 'title'>): boolean {
  return !validateTitle(draft.title) && !findTaskTemplateByTitle(draft.title);
}

export interface TemplateTapPlan {
  patch: Partial<BountyDraft>;
  /** The template's example goes into the details. */
  writesExample: boolean;
  /** Step 1 is complete after the tap, so the composer can move on. */
  advance: boolean;
  /** The poster's own details were written for a different title. */
  checkDetails: boolean;
}

export function planTemplateTap(
  draft: BountyDraft,
  template: TaskTemplate,
  { templateDetailsOn }: { templateDetailsOn: boolean }
): TemplateTapPlan {
  const detail = draft.description || '';
  const fromChip = !!detail && detail === chipWrittenDetail(draft.whenChipId, draft.title || '');
  const writesExample = templateDetailsOn && (!detail.trim() || isTemplateExample(detail));
  const ownDetails = !!detail.trim() && !fromChip && !isTemplateExample(detail);
  const titleChanged = !validateTitle(draft.title) && draft.title.trim() !== template.title;

  const patch: Partial<BountyDraft> = {
    title: template.title,
    category: template.category,
    requirements: undefined,
    amount: template.amount,
    isForHonor: false,
    ...(fromChip
      ? { description: chipWrittenDetail(draft.whenChipId, template.title) ?? '' }
      : writesExample
        ? { description: template.detailExample, detailExampleId: template.id }
        : {}),
    // The template says where the work happens. Online clears the address,
    // as choosing Online on the Where step does; in person keeps any address
    // the poster already gave, and the Where step asks for one if there is none.
    ...(template.workType === 'online'
      ? { workType: 'online' as const, location: '', latitude: undefined, longitude: undefined, neighborhood: undefined, zipCode: undefined }
      : { workType: 'in_person' as const }),
  };
  const next = { ...draft, ...patch };
  const checkDetails = ownDetails && titleChanged;
  return {
    patch,
    writesExample,
    checkDetails,
    // Always for a written example; for details the poster typed, only if they
    // already pass and weren't written for another job.
    advance:
      !checkDetails &&
      !validateTitle(next.title) &&
      !validateTaskDetail(next) &&
      !validateContactInfo(next.title, next.description),
  };
}
