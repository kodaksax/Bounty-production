/**
 * Contract: every screen owns its own edges (lib/system-bars.ts).
 *
 * The root layout used to reserve the status-bar and home-indicator areas for
 * the whole app and paint them in one app-wide colour. Most screens padded the
 * insets themselves as well, so the top gap doubled, and any screen whose top
 * wasn't the theme background got a band of the wrong colour above it. These
 * checks keep that from coming back:
 *
 *   1. The root layout reserves no inset and paints nothing over the bars.
 *   2. The retired app-wide colour/overlay modules stay retired.
 *   3. Every route handles its top edge — itself, or through a component it
 *      renders — unless it is listed below with the reason it doesn't need to.
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// What counts as handling the top edge.
const TOP_EDGE = [
  /insets\??\.top/, // padding the element that meets the top edge
  /<SafeAreaView\b/, // react-native-safe-area-context's view (top edge by default)
  /\bpt-safe\b/, // NativeWind's safe-area padding
  /<SettingsScreenHeader\b/, // pads insets.top itself
  /<AdminHeader\b/, // pads insets.top itself
  /<WorkspaceLayout\b/, // SafeAreaView edges={['top', ...]}
];

// Routes that legitimately draw nothing at the top edge.
const NO_TOP_EDGE: Record<string, string> = {
  'app/index.tsx': 'auth gate: a centred loader, or hands over to SignInForm',
  'app/manage/index.tsx': 'hand-off: a centred ScreenLoader, then redirects',
  'app/profile/index.tsx': 'redirect only',
  'app/in-progress/[bountyId]/hunter/apply.tsx': 'redirect only',
  'app/admin/bounty/[id]/requests.tsx': 'redirect only (to the case file Offers tab)',
  'app/admin/bounty/[id]/completions.tsx': 'redirect only (to the case file Work tab)',
  'app/admin/bounty/[id]/timeline.tsx': 'redirect only (to the case file Timeline tab)',
  'app/admin/liquidity-board.tsx': 'redirect only (to Today, Liquidity filter)',
  'app/admin/review-queue.tsx': 'redirect only (to Today, Review filter)',
  'app/admin/reports.tsx': 'redirect only (to Trust & Safety, Reports tab)',
  'app/admin/moderation.tsx': 'redirect only (to Trust & Safety, Listings tab)',
  'app/admin/verifications.tsx': 'redirect only (to Trust & Safety, ID reviews tab)',
  'app/auth/splash.tsx': 'centred logo, nothing near the edges',
  'app/onboarding/index.tsx': 'routing step: a centred loader or a centred retry message',
};

function routeFiles(dir = 'app'): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      // Not routes: colocated helpers and the composer's step components.
      if (['components', 'hooks', 'services', 'screens', 'initial-navigation'].includes(entry.name)) continue;
      out.push(...routeFiles(rel));
    } else if (/\.tsx$/.test(entry.name) && !entry.name.startsWith('_layout') && !entry.name.startsWith('+')) {
      out.push(rel);
    }
  }
  return out;
}

const IMPORT = /from\s+['"]([^'"]+)['"]/g;

function resolveImport(fromRel: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith('.')) base = path.join(path.dirname(fromRel), spec);
  else if (/^(components|app|lib|hooks)\//.test(spec)) base = spec;
  else return null;
  for (const ext of ['.tsx', '/index.tsx']) {
    const candidate = path.normalize(base + ext);
    if (fs.existsSync(path.join(ROOT, candidate))) return candidate.split(path.sep).join('/');
  }
  return null;
}

/** The route itself, or a local component it imports (one level), handles the top edge. */
function handlesTopEdge(routeRel: string): boolean {
  const src = read(routeRel);
  if (TOP_EDGE.some(re => re.test(src))) return true;
  for (const m of src.matchAll(IMPORT)) {
    const dep = resolveImport(routeRel, m[1]);
    if (dep && TOP_EDGE.some(re => re.test(read(dep)))) return true;
  }
  return false;
}

describe('safe-area edges contract', () => {
  it('the root layout reserves no inset and paints nothing over the system bars', () => {
    const layout = read('app/_layout.tsx');
    expect(layout).not.toMatch(/useSafeAreaInsets/);
    expect(layout).not.toMatch(/insets\.(top|bottom)/);
    expect(layout).not.toMatch(/BackgroundColorProvider|TopInsetOverlayProvider/);
  });

  it('the retired app-wide strip colour and overlay modules stay retired', () => {
    for (const gone of [
      'lib/context/BackgroundColorContext.tsx',
      'lib/context/TopInsetOverlayContext.tsx',
      'lib/hooks/useScreenBackground.ts',
    ]) {
      expect(fs.existsSync(path.join(ROOT, gone))).toBe(false);
    }
  });

  it('every route handles its own top edge', () => {
    const missing = routeFiles()
      .filter(rel => !(rel in NO_TOP_EDGE))
      .filter(rel => !handlesTopEdge(rel));
    // A new screen landing here draws its header under the clock and battery.
    // Pad the element that meets the top edge by useSafeAreaInsets().top (in
    // that element's colour), or wrap the screen in <SafeAreaView edges={['top', ...]}>.
    expect(missing).toEqual([]);
  });

  it('the allowlist only names routes that exist', () => {
    const routes = new Set(routeFiles());
    expect(Object.keys(NO_TOP_EDGE).filter(rel => !routes.has(rel))).toEqual([]);
  });
});
