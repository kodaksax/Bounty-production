/**
 * Whether a task-template tap writes the template's example into the step-1
 * details field ("What exactly, and when?") as real, editable draft text.
 *
 * Default ON: a flag that hasn't loaded, doesn't exist or is anything but
 * `false` (or the `control` variant) means the new behaviour. Set the flag to
 * false in PostHog to switch it off. Not an A/B test: traffic is too small.
 *
 * Off means the old behaviour: the example is only the field's placeholder.
 * Edited examples already in a draft keep passing Next either way.
 */

import { useFeatureFlag } from '../posthog';

export const COMPOSER_TEMPLATE_DETAILS_FLAG = 'composer-template-details';

export function isComposerTemplateDetailsOn(value: unknown): boolean {
  return value !== false && value !== 'control';
}

export function useComposerTemplateDetails(): boolean {
  return isComposerTemplateDetailsOn(useFeatureFlag(COMPOSER_TEMPLATE_DETAILS_FLAG));
}
