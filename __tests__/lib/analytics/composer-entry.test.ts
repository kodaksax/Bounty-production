/**
 * composer_opened.entry_kind (funnel report fixes, 2026-12-03). The helpers
 * that turn a link into an entry kind, and the shell wiring that sets it for
 * every way into the Post tab (pinned by source contract: the tab shell is
 * not rendered whole in jest).
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  COMPOSER_ENTRY_KINDS,
  composerEntryKindForLink,
  composerEntryKindForPath,
  composerLinkPath,
} from '../../../lib/analytics/composer-entry';
import { parseBountyAppTabUrl } from '../../../lib/navigation/bounty-app-tab';

const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../../', p), 'utf8');

describe('composer entry kinds', () => {
  it('are the five the funnel splits on', () => {
    expect(COMPOSER_ENTRY_KINDS).toEqual(['tab_visit', 'post_onboarding', 'cta', 'resume', 'deep_link']);
  });

  it('a link that names its kind keeps it; anything else is a deep link', () => {
    expect(composerEntryKindForLink('post_onboarding')).toBe('post_onboarding');
    expect(composerEntryKindForLink('cta')).toBe('cta');
    expect(composerEntryKindForLink('resume')).toBe('resume');
    expect(composerEntryKindForLink(['post_onboarding'])).toBe('post_onboarding');
    expect(composerEntryKindForLink(undefined)).toBe('deep_link');
    expect(composerEntryKindForLink('tab_visit')).toBe('deep_link');
    expect(composerEntryKindForLink('anything')).toBe('deep_link');
  });

  it('composerLinkPath still opens the Post tab, and round-trips its kind', () => {
    const p = composerLinkPath('post_onboarding');
    expect(p).toBe('/tabs/bounty-app?tab=postings&entry=post_onboarding');
    expect(parseBountyAppTabUrl(p).tab).toBe('postings');
    expect(composerEntryKindForPath(p)).toBe('post_onboarding');
    expect(composerEntryKindForPath(composerLinkPath('cta'))).toBe('cta');
    expect(composerEntryKindForPath('/tabs/bounty-app?tab=postings')).toBe('deep_link');
  });
});

describe('call sites set entry_kind (source contract)', () => {
  it('the founder note sends posters to the composer as post_onboarding', () => {
    expect(read('app/onboarding/founder-note.tsx')).toContain("composerLinkPath('post_onboarding')");
  });

  it("a job page's Post again is a cta", () => {
    expect(read('app/postings/[bountyId]/index.tsx')).toContain("const POST_BOUNTY_ROUTE = composerLinkPath('cta');");
  });

  describe('the tab shell (app/tabs/bounty-app.tsx)', () => {
    const src = read('app/tabs/bounty-app.tsx');
    const body = (name: string) => {
      const start = src.indexOf(`const ${name} = useCallback(`);
      expect(start).toBeGreaterThan(-1);
      return src.slice(start, src.indexOf('}, [', start));
    };

    it('arriving on the Post tab by link reads the link; any other arrival is a tab visit', () => {
      expect(src).toContain(
        "paramScreen === 'postings' ? composerEntryKindForLink(composerEntryParam) : 'tab_visit'"
      );
    });

    it('moments CTAs and Search "Post this" are cta', () => {
      expect(body('openComposer')).toContain("setComposerEntryKind('cta')");
      expect(body('openComposerFromElsewhere')).toContain("setComposerEntryKind('cta')");
    });

    it('the app-open resume sheet is resume', () => {
      expect(body('continueToComposer')).toContain("setComposerEntryKind('resume')");
    });

    it('links and stored navigation intents into the Post tab use the link kind', () => {
      expect(src).toContain('setComposerEntryKind(composerEntryKindForPath(pending))');
      expect(src).toContain('setComposerEntryKind(composerEntryKindForLink(composerEntryParam))');
    });

    it('leaving the Post tab resets to tab_visit', () => {
      expect(src).toMatch(/setComposerEntryPoint\(undefined\)\s*\n\s*setComposerEntryKind\('tab_visit'\)/);
    });

    it('hands it to the composer', () => {
      expect(src).toContain('entryKind={composerEntryKind}');
    });
  });

  it('the postings screen: empty-state CTA is cta, the New pill a tab visit', () => {
    const src = read('app/tabs/postings-screen.tsx');
    expect(src).toContain("useRef<ComposerEntryKind>(deliberateTapParam === '1' ? 'cta' : 'tab_visit')");
    expect(src).toContain("composerEntryKindRef.current = 'cta'");
    expect(src).toContain('entryKind={composerEntryKindRef.current}');
  });
});
