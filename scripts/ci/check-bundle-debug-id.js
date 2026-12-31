#!/usr/bin/env node
/**
 * scripts/ci/check-bundle-debug-id.js
 *
 * Fails unless every JS bundle in an `expo export --source-maps` output
 * contains the debug ID its source map declares.
 *
 * Sentry matches an event to a source map by that ID. Until #1179 the ID was
 * only in the map: uploads succeeded, no event ever matched one, and every
 * Android stack trace stayed minified. metro.config.cjs now puts it in the
 * bundle; this catches a Metro, Expo or Sentry change that stops doing so.
 *
 * Usage: node scripts/ci/check-bundle-debug-id.js <export-dir>
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** Source maps next to the bundles Metro wrote (.hbc for native, .js for web). */
function findSourceMaps(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return findSourceMaps(full);
    return /\.(hbc|js)\.map$/.test(entry.name) ? [full] : [];
  });
}

/** One message per bundle whose events Sentry could not match to its map. */
function findDebugIdProblems(dir) {
  const maps = fs.existsSync(dir) ? findSourceMaps(dir) : [];
  if (maps.length === 0) {
    return [`no source maps under ${dir}; was it exported with --source-maps?`];
  }
  return maps.flatMap(mapPath => {
    const bundlePath = mapPath.slice(0, -'.map'.length);
    const name = path.relative(dir, bundlePath);
    if (!fs.existsSync(bundlePath)) return [`${name}: source map has no bundle`];
    const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    const debugId = map.debugId || map.debug_id;
    if (!debugId) return [`${name}: source map has no debug ID`];
    // Hermes stores ASCII string literals as plain bytes, so this also works on .hbc.
    if (!fs.readFileSync(bundlePath).includes(debugId)) {
      return [`${name}: debug ID ${debugId} is in the source map but not in the bundle`];
    }
    return [];
  });
}

module.exports = { findDebugIdProblems };

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('Usage: node scripts/ci/check-bundle-debug-id.js <export-dir>');
    process.exit(1);
  }
  const problems = findDebugIdProblems(dir);
  if (problems.length > 0) {
    problems.forEach(p => console.error(`[check-bundle-debug-id] ${p}`));
    console.error('[check-bundle-debug-id] Sentry could not symbolicate these. See metro.config.cjs.');
    process.exit(1);
  }
  console.log('[check-bundle-debug-id] every bundle carries its debug ID.');
}
