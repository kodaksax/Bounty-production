/**
 * Words people can read, and screens that hold still when asked
 * (#1175, #1215, #1243).
 *
 * The app was once dark only. Pale Tailwind text left over from then is close
 * to invisible on the light theme's cream: the "Did you mean gmail.com?" that
 * rescues a mistyped sign-in measured 1.11:1.
 */
import fs from 'node:fs';
import path from 'node:path';
import { darkTheme } from '../../lib/themes/darkTheme';
import { lightTheme } from '../../lib/themes/lightTheme';

const ROOT = path.resolve(__dirname, '../..');
const sources = (dir: string): string[] =>
  fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(file);
    return /\.tsx$/.test(entry.name) ? [file] : [];
  });
const SCREENS = ['app', 'components'].flatMap(sources);
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** WCAG contrast between two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, b_] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b_;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe.each([
  ['light', lightTheme],
  ['dark', darkTheme],
] as const)('%s theme: the colours these words now use', (_name, theme) => {
  it.each([
    ['a warning on the page', theme.warningText, theme.background],
    ['a warning in its box', theme.warningText, theme.warningTint],
    ['an error on the page', theme.errorText, theme.background],
    ['an error in its box', theme.errorText, theme.errorTint],
    ['small grey words on the page', theme.textSecondary, theme.background],
  ])('%s is at least 4.5:1', (_what, text, behind) => {
    expect(contrast(text, behind)).toBeGreaterThanOrEqual(4.5);
  });
});

it('the old sign-in hint really was unreadable (checks the measure itself)', () => {
  expect(contrast('#FDE047', lightTheme.background)).toBeLessThan(1.2);
});

it('no screen uses pale Tailwind text meant for a dark page', () => {
  // Retired screens, replaced by redirects in #1265.
  const RETIRED = new Set(['app/tabs/postings-screen.tsx', 'app/tabs/messenger/index.tsx']);
  const PALE = /text-(yellow|amber|orange|red|rose|green|emerald|blue|sky)-[1-4]00\b/;
  expect(SCREENS.filter((file) => !RETIRED.has(file) && PALE.test(read(file)))).toEqual([]);
});

it('every animation that loops stops for people who asked for less motion', () => {
  const loops = SCREENS.filter((file) => /Animated\.loop|withRepeat\(/.test(read(file)));
  expect(loops.length).toBeGreaterThan(5);
  expect(loops.filter((file) => !/prefersReducedMotion|isReduceMotionEnabled|useReducedMotion/.test(read(file)))).toEqual([]);
});

it('"Forgot password?" is big enough to read and to hit', () => {
  const form = read('app/auth/sign-in-form.tsx');
  const at = form.indexOf('accessibilityLabel="Forgot password"');
  const control = form.slice(at, at + 420);
  const slop = Number(/hitSlop=\{\{ top: (\d+), bottom: \1\b/.exec(control)?.[1]);
  expect(control).toContain('theme.textStyles.caption');
  expect(lightTheme.textStyles.caption.lineHeight + slop * 2).toBeGreaterThanOrEqual(44);
});
