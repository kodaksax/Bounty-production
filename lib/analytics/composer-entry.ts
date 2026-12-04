import { bountyAppTabPath } from '../navigation/bounty-app-tab';

/**
 * `entry_kind` on `composer_opened`: how the poster reached the composer.
 * `entry_point` says which surface; this says whether reaching it was intent.
 *
 *   tab_visit        the Post tab (tab bar or swipe), or the in-screen "New"
 *                    pill on the postings screen. A visit, not a stated intent:
 *                    every settled visit to the Post tab sends composer_opened.
 *   post_onboarding  onboarding finished with poster intent and the founder
 *                    note dropped the person on the Post tab without a tap.
 *   cta              a "Post a bounty" style button somewhere else: a moment,
 *                    Search's "Post this", a job page's "Post again", the
 *                    postings screen's empty-state CTA.
 *   resume           the app-open "your draft is waiting" sheet's Continue.
 *   deep_link        any other link into the Post tab (`?tab=postings`, a
 *                    stored navigation intent, a notification).
 *
 * Added 2026-12-03: earlier composer_opened events have no entry_kind. The
 * 2026-12-03 funnel report read every Post-tab visit and every automatic
 * post-onboarding open as intent; filter on entry_kind instead.
 */
export const COMPOSER_ENTRY_KINDS = [
  'tab_visit',
  'post_onboarding',
  'cta',
  'resume',
  'deep_link',
] as const;

export type ComposerEntryKind = (typeof COMPOSER_ENTRY_KINDS)[number];

/** The tab-shell route param a link uses to say why it opens the Post tab. */
export const COMPOSER_ENTRY_PARAM = 'entry';

/** Kinds a link may name for itself. Anything else is a deep link. */
type LinkEntryKind = Extract<ComposerEntryKind, 'post_onboarding' | 'cta' | 'resume'>;
const LINK_ENTRY_KINDS: ReadonlySet<string> = new Set<LinkEntryKind>(['post_onboarding', 'cta', 'resume']);

/**
 * A link to the Post tab that says how the poster got there: the founder
 * note (post_onboarding) and a job page's "Post again" (cta).
 */
export function composerLinkPath(kind: LinkEntryKind): string {
  return `${bountyAppTabPath('postings')}&${COMPOSER_ENTRY_PARAM}=${kind}`;
}

/**
 * The entry kind for a link that lands on the Post tab: the kind the link
 * names (see composerLinkPath), else deep_link.
 */
export function composerEntryKindForLink(entryParam: unknown): ComposerEntryKind {
  const v = Array.isArray(entryParam) ? entryParam[0] : entryParam;
  return typeof v === 'string' && LINK_ENTRY_KINDS.has(v) ? (v as LinkEntryKind) : 'deep_link';
}

/** Same as composerEntryKindForLink, from a path such as a stored navigation intent. */
export function composerEntryKindForPath(path: string): ComposerEntryKind {
  try {
    return composerEntryKindForLink(
      new URL(path, 'http://localhost').searchParams.get(COMPOSER_ENTRY_PARAM) ?? undefined
    );
  } catch {
    return 'deep_link';
  }
}
