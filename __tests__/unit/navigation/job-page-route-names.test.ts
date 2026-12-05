/**
 * JOB_PAGE_ROUTE must name real ROOT-stack routes, as Expo Router builds them
 * from app/. A folder with its own _layout is one root route named after the
 * folder: the poster's job page is "postings/[bountyId]", not
 * "postings/[bountyId]/index". The first version of "Job ›" (PR #1048) used the
 * latter, so on the poster side it never matched and kept stacking job pages;
 * its tests passed because they used the same wrong name in hand-written state.
 *
 * This reads the route tree from the actual files with Expo Router's own
 * getRoutes, so moving or adding a _layout fails here instead of silently.
 */
import fs from 'fs';
import path from 'path';
import { JOB_PAGE_ROUTE } from '../../../lib/navigation/job-page-below';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getRoutes } = require('expo-router/build/getRoutes');

const APP_DIR = path.resolve(__dirname, '../../../app');

function listRouteFiles(dir: string, rel = '.'): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const childRel = `${rel}/${entry.name}`;
    if (entry.isDirectory()) return listRouteFiles(path.join(dir, entry.name), childRel);
    return /\.(tsx?|jsx?)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [childRel] : [];
  });
}

function rootRouteNames(): string[] {
  const files = listRouteFiles(APP_DIR);
  const context = Object.assign(() => ({ default: () => null }), {
    keys: () => files,
    resolve: (key: string) => key,
    id: 'app',
  });
  const root = getRoutes(context, {
    internal_stripLoadRoute: true,
    platform: 'ios',
    skipGenerated: true,
    importMode: 'sync',
  });
  return (root?.children ?? []).map((child: { route: string }) => child.route);
}

describe('JOB_PAGE_ROUTE names real root-stack routes', () => {
  const names = rootRouteNames();

  it('finds the root routes at all (guards the harness itself)', () => {
    expect(names).toContain('tabs');
  });

  it.each(Object.entries(JOB_PAGE_ROUTE))('%s job page: %s', (_role, name) => {
    expect(names).toContain(name);
  });
});
