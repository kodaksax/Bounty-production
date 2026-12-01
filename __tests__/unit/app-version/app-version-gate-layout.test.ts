/**
 * Contract: in app/_layout.tsx the mandatory-update gate wraps the subtree
 * that owns every way into the app. If someone moves the router, the auth
 * provider or a deep-link handler outside <AppVersionGate>, an unsupported
 * binary could reach a screen again; this test fails first.
 *
 * Source-level on purpose: rendering the real root layout pulls in every
 * provider and native module in the app.
 */

import fs from 'fs';
import path from 'path';

const source = fs.readFileSync(path.resolve(__dirname, '../../../app/_layout.tsx'), 'utf8');

function componentBody(name: string): string {
  const start = source.indexOf(`const ${name} = () => {`);
  expect(start).toBeGreaterThan(-1);
  // Up to the next top-level declaration.
  const rest = source.slice(start + 1);
  const end = rest.search(/\n(?:const|function|export) /);
  return rest.slice(0, end === -1 ? undefined : end);
}

describe('root layout wiring', () => {
  it('wraps LayoutContent in AppVersionGate', () => {
    expect(source).toMatch(/<AppVersionGate>\s*<LayoutContent \/>\s*<\/AppVersionGate>/);
    // And LayoutContent is rendered nowhere else.
    expect(source.match(/<LayoutContent \/>/g)).toHaveLength(1);
  });

  it('every entry point lives inside LayoutContent', () => {
    const body = componentBody('LayoutContent');
    for (const entry of [
      '<Stack', // expo-router: normal navigation, deep/universal links, auth callbacks
      '<AuthProvider>',
      '<DeepLinkAnalyticsGate />',
      '<BranchDeepLinkGate />',
      '<SessionMonitorGate />',
      '<NotificationProvider>', // notification-tap routing
    ]) {
      expect(body).toContain(entry);
    }
  });

  it('the router is mounted only inside LayoutContent', () => {
    const code = source
      .split('\n')
      .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');
    expect(code.match(/<Stack[\s>]/g)).toHaveLength(1);
    expect(code).not.toMatch(/<Slot\b/);
  });
});
