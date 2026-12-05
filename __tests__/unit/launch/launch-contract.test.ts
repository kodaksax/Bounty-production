/**
 * Contract: the in-app launch screen is an exact copy of the native splash
 * compiled into the binary, and the launch path is wired so the native splash
 * is held, handed off invisibly, and always released.
 *
 * Source-level on purpose (like app-version-gate-layout.test.ts): rendering
 * the real root layout pulls in every provider and native module.
 */
import fs from 'fs';
import path from 'path';
import { PNG } from 'pngjs';
import {
  LAUNCH_MARK_SIZE,
  LAUNCH_MARK_SPAN,
  LAUNCH_PALETTE,
} from '../../../lib/launch/launch-palette';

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

describe('in-app launch screen matches the native splash', () => {
  it('same background per scheme', () => {
    const cfg = splashPluginConfig();
    expect(cfg.backgroundColor.toUpperCase()).toBe(LAUNCH_PALETTE.light.background.toUpperCase());
    const darkBackground = cfg.dark?.backgroundColor ?? cfg.backgroundColor;
    expect(darkBackground.toUpperCase()).toBe(LAUNCH_PALETTE.dark.background.toUpperCase());
  });

  it('same image file, same box size', () => {
    const cfg = splashPluginConfig();
    expect(cfg.imageWidth).toBe(LAUNCH_MARK_SIZE);
    const palette = read('lib/launch/launch-palette.ts');
    const image = cfg.image.replace(/^\.\//, '');
    expect(palette).toContain(`require('../../${image}')`);
    expect(cfg.dark?.image).toBeUndefined();
  });

  it('the ring is sized off the crosshair actually inside the image', () => {
    const cfg = splashPluginConfig();
    const png = PNG.sync.read(fs.readFileSync(path.join(ROOT, cfg.image)));
    let min = png.width;
    let max = -1;
    for (let y = 0; y < png.height; y++) {
      for (let x = 0; x < png.width; x++) {
        if (png.data[(y * png.width + x) * 4 + 3] > 0) {
          if (x < min) min = x;
          if (x > max) max = x;
        }
      }
    }
    const span = ((max - min + 1) / png.width) * LAUNCH_MARK_SIZE;
    expect(Math.abs(span - LAUNCH_MARK_SPAN)).toBeLessThan(1);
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
