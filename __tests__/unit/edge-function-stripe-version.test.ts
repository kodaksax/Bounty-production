/**
 * Every edge function talks to Stripe through the same package.
 *
 * reconciliation used to load its own copy (stripe@14.21.0 from esm.sh) while
 * the functions whose records it checks ran npm:stripe@14 (#1233).
 * supabase/functions/deno.lock, which deploys enforce, decides the exact version.
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '../../supabase/functions');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === 'node_modules') return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

test('all edge functions import Stripe from npm:stripe@14', () => {
  const specifiers = new Map<string, string[]>();
  for (const file of sources(ROOT)) {
    for (const match of fs.readFileSync(file, 'utf8').matchAll(/from\s+['"]([^'"]*\bstripe@[^'"]+)['"]/g)) {
      specifiers.set(match[1], [...(specifiers.get(match[1]) ?? []), path.relative(ROOT, file)]);
    }
  }
  expect([...specifiers.keys()]).toEqual(['npm:stripe@14']);
});

test('the lock file fixes the version', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'deno.lock'), 'utf8'));
  expect(lock.specifiers['npm:stripe@14']).toMatch(/^14\.\d+\.\d+$/);
  expect(lock.specifiers['npm:@supabase/supabase-js@2']).toMatch(/^2\.\d+\.\d+$/);
  expect(lock.redirects['https://esm.sh/@supabase/supabase-js@2']).toMatch(/supabase-js@2\.\d+\.\d+$/);
});
