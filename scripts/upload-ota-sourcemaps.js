#!/usr/bin/env node
/**
 * scripts/upload-ota-sourcemaps.js
 *
 * Uploads the source maps of the update `eas update` just published, so Sentry
 * can read stack traces from it (#1179). Native builds upload their own maps
 * during the Gradle/Xcode build; nothing did it for OTA updates.
 *
 * Run it right after `eas update`, which leaves the exact published bundles and
 * maps in dist/. A fresh export is not a substitute: a different bundle has a
 * different debug ID.
 *
 * Without SENTRY_AUTH_TOKEN it warns and exits 0: the update is already live,
 * and a missing token is not a failed publish. A failed upload exits 1.
 *
 * Usage: SENTRY_AUTH_TOKEN=... node scripts/upload-ota-sourcemaps.js [dir]
 */

'use strict';

const { spawnSync } = require('child_process');
const { findDebugIdProblems } = require('./ci/check-bundle-debug-id');

/** GitHub Actions shows these on the run page; elsewhere they are plain lines. */
function report(level, message) {
  const prefix = process.env.GITHUB_ACTIONS ? `::${level}::` : `[upload-ota-sourcemaps] ${level}: `;
  console.error(`${prefix}${message}`);
}

function main(dir) {
  if (!process.env.SENTRY_AUTH_TOKEN) {
    report(
      'warning',
      'SENTRY_AUTH_TOKEN is not set, so source maps were not uploaded. Sentry stack traces from this update will be minified.'
    );
    return 0;
  }

  const problems = findDebugIdProblems(dir);
  if (problems.length > 0) {
    problems.forEach(p => report('error', p));
    return 1;
  }

  // Organization and project come from the @sentry/react-native/expo plugin
  // entry in app.json, the same place native builds read them.
  const uploader = require.resolve('@sentry/react-native/scripts/expo-upload-sourcemaps.js');
  const result = spawnSync(process.execPath, [uploader, dir], { stdio: 'inherit' });
  if (result.status !== 0) {
    report('error', 'Source map upload failed. The update itself is published and unaffected.');
    return 1;
  }
  return 0;
}

if (require.main === module) process.exit(main(process.argv[2] || 'dist'));
