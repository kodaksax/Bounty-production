/**
 * My Jobs when nothing needs the viewer right now: either they're all caught
 * up, or their offers are waiting on posters.
 *
 * Whole-Job Test rerun (2026-11-29): with an offer waiting, a helper's My Jobs
 * said "You're all caught up" and "We'll tell you as soon as someone chooses
 * you", while the job page and offer sheet said "We'll tell you either way".
 * Waiting offers now get their own title and the job page's words
 * (offerToldEitherWay).
 */
import { FOCUS_POLICY } from '../constants/focus-policy';
import { offerToldEitherWay } from '../utils/hunter-stage-copy';
import { firstName } from './format';
import type { IconName, MyOffer } from './types';

export interface NothingNeedsYouCopy {
  icon: IconName;
  title: string;
  message: string;
}

export function describeNothingNeedsYou(
  waiting: readonly Pick<MyOffer, 'posterName'>[],
  hasJobs = true
): NothingNeedsYouCopy {
  if (waiting.length === 0) {
    return { icon: 'check-circle', title: "You're all caught up", message: hasJobs ? 'Your finished jobs are under Switch.' : 'Your past offers are under Switch.' };
  }
  if (waiting.length === 1) {
    const name = waiting[0].posterName;
    const poster = firstName(name) ?? 'the poster';
    return {
      icon: 'hourglass-empty',
      title: `Your offer is with ${poster}`,
      message: offerToldEitherWay(name) ?? `We'll tell you as soon as ${poster} decides.`,
    };
  }
  return {
    icon: 'hourglass-empty',
    title: `Your ${waiting.length} offers are waiting for an answer`,
    message: FOCUS_POLICY.othersToldOnHire
      ? "We'll tell you either way, as soon as each poster decides."
      : "We'll tell you as soon as each poster decides.",
  };
}
