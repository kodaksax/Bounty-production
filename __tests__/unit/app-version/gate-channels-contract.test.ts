/**
 * Contract between eas.json and the update gate's channel allowlist: every
 * profile that can reach customers is enforced, every internal one is not.
 */
import fs from 'fs';
import path from 'path';
import { EXEMPT_CHANNELS } from '../../../lib/app-version/installed-app';

const ROOT = path.resolve(__dirname, '../../..');
const eas = JSON.parse(fs.readFileSync(path.join(ROOT, 'eas.json'), 'utf8'));
const refs = JSON.parse(fs.readFileSync(path.join(ROOT, 'lib/config/supabase-refs.json'), 'utf8'));

it('the production profile builds the production channel, which is never exempt', () => {
  expect(eas.build.production.channel).toBe('production');
  expect(EXEMPT_CHANNELS).not.toContain('production');
});

it('exempts exactly the channels of the non-production build profiles', () => {
  const internal = Object.entries(eas.build as Record<string, { channel?: string }>)
    .filter(([profile]) => profile !== 'production')
    .map(([, config]) => config.channel);
  expect([...EXEMPT_CHANNELS].sort()).toEqual(internal.sort());
});

it('no exempt channel uses the production database, so policies are separate too', () => {
  for (const channel of EXEMPT_CHANNELS) {
    expect(refs.byChannel[channel]).toBeTruthy();
    expect(refs.byChannel[channel]).not.toBe(refs.byChannel.production);
  }
});

it('nothing in the app overrides the update request headers (the one way JS could change the channel)', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(file);
      } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
        if (/setUpdate(URLAnd)?RequestHeadersOverride/.test(fs.readFileSync(file, 'utf8'))) offenders.push(file);
      }
    }
  };
  ['app', 'components', 'hooks', 'lib', 'providers'].forEach(dir => walk(path.join(ROOT, dir)));
  expect(offenders).toEqual([]);
});
