# Mandatory-update gate backport to 2.1.4 (OTA)

The remote gate (`AppVersionGate`, commit 4062f126) ships in 2.2.4+. Builds before that
cannot be blocked by any database setting; the only ways to reach them are email and an OTA
update. This branch (`ota/gate-backport-2.1.4`) is `9621356` (the commit iOS 2.1.4 build 107
and Android 2.1.4 build 90 were built from) plus the gate. Only `app/_layout.tsx` differed.

## Why it can ship as OTA
- No native input changed: fingerprints computed from `9621356` and from this branch are
  identical on both platforms (0 differing sources).
- Bundles compile for iOS and Android; the 6 app-version suites (115 tests) pass.
- `expo-application` and `expo-updates` are already in the 2.1.4 binaries.

## How to publish (human-triggered)
1. GitHub → Actions → **EAS Update - 2.1.4 Update-Gate Backport** → Run workflow on
   `ota/gate-backport-2.1.4`. Do **iOS first**, rollout 25 (or whatever you choose).
2. The guardrail pins to the exact 2.1.4 build and fails closed on any fingerprint mismatch.
3. Verify on a 2.1.4 device (the OTA applies on the second cold launch after download).
4. Raise the rollout, then repeat for Android.

## Kill switch / rollback
- `UPDATE public.app_version_policy SET force_update_enabled = false WHERE id = 1;`
- `eas update:revert-update-rollout --branch production`

## Notes
- The gate fails open (no network, no row, bad data), so it cannot lock out users on its own.
- Update messages shown by the gate come from `app_version_policy.update_message`.
