/**
 * Contract: the native splash and the in-app launch screen are one design,
 * and the launch path is wired so the native splash is held, handed off
 * invisibly, and always released.
 *
 * Source-level on purpose (like app-version-gate-layout.test.ts): rendering
 * the real root layout pulls in every provider and native module.
 */
import fs from 'fs';
import path from 'path';
import {
  LAUNCH_MARK_SIZE,
  LAUNCH_MARK_SPAN,
  LAUNCH_PALETTE,
} from '../../../lib/launch/launch-palette';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const generator = require('../../../scripts/generate-launch-assets.js');

const ROOT = path.resolve(__dirname, '../../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const appJson = JSON.parse(read('app.json'));

function splashPluginConfig(): Record<string, any> {
  const entry = appJson.expo.plugins.find(
    (p: unknown) => Array.isArray(p) && p[0] === 'expo-splash-screen'
  );
  expect(entry).toBeTruthy();
  return entry[1];
}

/** Code lines only, so a comment mentioning an API doesn't count as a call. */
function code(source: string): string {
  return source
    .split('\n')
    .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');
}

describe('native splash matches the in-app launch screen', () => {
  it('same colours per scheme', () => {
    const cfg = splashPluginConfig();
    expect(cfg.backgroundColor.toUpperCase()).toBe(LAUNCH_PALETTE.light.background.toUpperCase());
    expect(cfg.dark.backgroundColor.toUpperCase()).toBe(LAUNCH_PALETTE.dark.background.toUpperCase());
  });

  it('same mark files, same size', () => {
    const cfg = splashPluginConfig();
    expect(cfg.imageWidth).toBe(LAUNCH_MARK_SIZE);
    expect(cfg.image).toBe('./assets/images/splash-mark.png');
    expect(cfg.dark.image).toBe('./assets/images/splash-mark-dark.png');
    const launchPalette = read('lib/launch/launch-palette.ts');
    expect(launchPalette).toContain("require('../../assets/images/splash-mark.png')");
    expect(launchPalette).toContain("require('../../assets/images/splash-mark-dark.png')");
  });

  it('the marks are cropped to the crosshair, so the ring sizes off the full box', () => {
    expect(LAUNCH_MARK_SPAN).toBe(LAUNCH_MARK_SIZE);
  });

  it('the generator is tuned to the same size and colours', () => {
    expect(generator.MARK_SIZE_PT).toBe(LAUNCH_MARK_SIZE);
    const colors = Object.fromEntries(
      generator.OUTPUTS.map((o: { file: string; color: string }) => [o.file, o.color.toUpperCase()])
    );
    expect(colors['assets/images/splash-mark.png']).toBe(LAUNCH_PALETTE.light.mark.toUpperCase());
    expect(colors['assets/images/splash-mark-dark.png']).toBe(LAUNCH_PALETTE.dark.mark.toUpperCase());
  });

  it('the committed marks are exactly what the generator makes from bounty-icon.png', () => {
    for (const { file, buffer } of generator.build()) {
      expect(fs.readFileSync(path.join(ROOT, file)).equals(buffer)).toBe(true);
    }
  });

  it('iOS launches with light status-bar icons (both launch backgrounds are dark enough)', () => {
    expect(appJson.expo.ios.infoPlist.UIStatusBarStyle).toBe('UIStatusBarStyleLightContent');
  });
});

describe('the native splash is held, handed off, and always released', () => {
  it('index.js holds it before the root component registers', () => {
    const entry = code(read('index.js'));
    const hold = entry.indexOf('preventNativeSplashAutoHide()');
    const register = entry.indexOf('registerRootComponent(Root)');
    expect(hold).toBeGreaterThan(-1);
    expect(register).toBeGreaterThan(hold);
  });

  it('only lib/launch/native-splash.ts talks to expo-splash-screen', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of fs.readdirSync(path.join(ROOT, dir))) {
        const rel = path.join(dir, name);
        const stat = fs.statSync(path.join(ROOT, rel));
        if (stat.isDirectory()) walk(rel);
        else if (/\.(tsx?|jsx?)$/.test(name) && /expo-splash-screen['"]/.test(code(read(rel)))) {
          offenders.push(rel.replace(/\\/g, '/'));
        }
      }
    };
    ['app', 'components', 'hooks', 'providers', 'lib'].forEach(walk);
    if (/expo-splash-screen['"]/.test(code(read('index.js')))) offenders.push('index.js');
    expect(offenders).toEqual(['lib/launch/native-splash.ts']);
  });

  it('the root layout renders the launch screen outside every provider', () => {
    const layout = read('app/_layout.tsx');
    const closeProviders = layout.indexOf('</PostHogProvider>');
    const launch = layout.indexOf('<LaunchScreen fontsReady=');
    expect(launch).toBeGreaterThan(closeProviders);
    expect(code(layout)).not.toMatch(/preventAutoHideAsync|showNativeSplash/);
  });

  it('every way the first screen can settle reports it', () => {
    expect(read('app/tabs/bounty-app.tsx')).toContain("markLaunchReady('home')");
    expect(read('app/index.tsx')).toContain("markLaunchReady('sign_in')");
    expect(read('app/index.tsx')).toContain("markLaunchReady('connection')");
    expect(read('components/launch/launch-route-reporter.tsx')).toContain("markLaunchReady('route')");
    expect(read('components/app-version/app-version-gate.tsx')).toContain(
      "markLaunchReady('update_required')"
    );
    expect(read('app/_layout.tsx')).toContain("markLaunchReady('error')");
  });

  it('the route reporter sits inside the auth provider, within the router tree', () => {
    const layout = read('app/_layout.tsx');
    const start = layout.indexOf('const LayoutContent = () => {');
    const body = layout.slice(start, layout.indexOf('\nfunction RootLayout', start));
    const auth = body.indexOf('<AuthProvider>');
    const reporter = body.indexOf('<LaunchRouteReporter />');
    expect(auth).toBeGreaterThan(-1);
    expect(reporter).toBeGreaterThan(auth);
    expect(body.indexOf('</AuthProvider>')).toBeGreaterThan(reporter);
  });
});
