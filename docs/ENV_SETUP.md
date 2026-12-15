# Environment setup for Expo / EAS / Supabase / Stripe

This file shows the exact `eas` secret commands and verification steps for BOUNTYExpo.

1) Add secrets to EAS (example):

```bash
# Staging secrets
eas secret:create --name STAGING_SUPABASE_URL --value "https://your-staging-branch.supabase.co" --profile preview
eas secret:create --name STAGING_SUPABASE_ANON_KEY --value "pk.staging_example" --profile preview
eas secret:create --name STRIPE_TEST_PUBLISHABLE_KEY --value "pk_test_staging_example" --profile preview

# Production secrets
eas secret:create --name PRODUCTION_SUPABASE_URL --value "https://your-production.supabase.co" --profile production
eas secret:create --name PRODUCTION_SUPABASE_ANON_KEY --value "pk.prod_example" --profile production
eas secret:create --name STRIPE_LIVE_PUBLISHABLE_KEY --value "pk_live_example" --profile production
```

2) Verify `eas.json` profiles (this repo already contains `development`, `preview`, and `production` profiles).

3) Local development with Expo Go (no EAS build):

Install `cross-env` once:

```bash
npm install --save-dev cross-env
```

Start Expo with a chosen env (script added to `package.json`):

```bash
npm run start:dev     # loads .env.development
npm run start:staging # loads .env.staging (production bundle)
npm run start:prod    # loads .env.production (production bundle)
```

### Staging app on the iOS Simulator (installs next to the App Store app)

`APP_VARIANT=staging` gives the binary its own name ("BOUNTY (Staging)"), icon,
scheme (`bountyexpo-workspace-staging`) and bundle ID
(`com.bounty.BOUNTYExpo.staging`). See `APP_VARIANTS` in `app.config.js`.

```bash
npm run start:staging          # terminal 1: Metro, staging env, production bundle
npm run ios:staging            # terminal 2: build + install the staging dev client
npm run prebuild:ios:staging   # only after switching variants: regenerates ios/
```

`expo run:ios` reuses an existing `ios/` folder, so after running a different
variant, regenerate it first or the old bundle ID and scheme stay baked in.

`start:staging` and `start:prod` serve a production bundle (`--no-dev --minify`,
no hot reload or dev menu) with `EXPO_NO_DOTENV=1`. A development bundle always
reads `.env`, `.env.development`, `.env.local` and `.env.development.local` from
the project folder at runtime, so a dev bundle would silently use `.env.local`
values (the dev project) on top of `.env.production`. After switching scripts,
fully close the app on the device before reopening it, or it keeps running the
previous bundle.

4) Verify values at runtime in the app:

```ts
import Constants from 'expo-constants';
console.log('env', Constants.expoConfig?.extra);
```

5) Notes & security:
- Only publishable keys and anon supabase keys belong on the client.
- Keep secret keys on your server (or use EAS secrets for build-time injection).
- If you need to change endpoints without rebuilding, consider a small server-side remote-config endpoint.
