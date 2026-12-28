# Notes for Claude Code

Bounty is a local task marketplace. Posters post paid tasks ("bounties"),
hunters (helpers) apply, the poster hires one, the hunter does the work, the
poster approves it and the hunter is paid out. This repo is the mobile app
(Expo / React Native) and its backend (Supabase Postgres + Edge Functions,
Stripe Connect, Resend email, Expo push).

Read this file, then the code you are about to change. `README.md` and much
of `docs/` are older than the code: where they disagree, the code wins.

## Rules that never bend

- **Never merge, deploy or apply a migration without the owner's go.** That
  includes `supabase db push`, `supabase functions deploy`, `eas update`,
  `eas build --profile production`, and pushing to `main` or `release/**`.
- **Production is read-only** unless the owner approves the exact command.
  The Supabase CLI is linked to **staging**. Production commands must pass
  `--project-ref xwlwqzzphmmhghiqvkeu` explicitly and need the owner's go.
- **This repo is public.** No secrets, keys, user data (emails, phone
  numbers, addresses, user IDs), production metrics, or details of an
  unfixed security hole in code, commits, issues or PR text. Report security
  problems to the owner directly, not on GitHub.
- **Fee math comes from the shared fee code** (see Money below), never from a
  design, a doc or a number typed into copy.
- **Helpers are paid inside the app.** Never add copy or flows that suggest
  Venmo, cash or any other off-app payment.
- **No fake activity.** No seeded jobs, transactions, reviews or users meant
  to look real. Test data goes on staging and is flagged (`bounties.is_test`,
  `profiles.is_internal`).
- Flag architecture changes (new services, schema redesigns, payment flow
  changes) for the human CTO before building them.

## What merging to `main` does

Know this before you ask for a merge:

| Workflow | Trigger | Effect |
|---|---|---|
| `deploy-edge-functions.yml` | push to `main` touching `supabase/functions/**` | **Deploys changed Edge Functions to production** (after a production RLS check) |
| `sync-staging-functions.yml` | push to `main`, schedule | Deploys functions to staging |
| `eas-deploy.yml` | push to `main` (preview profile); `release/**` or a tag (**production** profile) | EAS native builds |
| `eas-update-production.yml` | manual only | OTA update to production phones |
| `ci.yml` | every PR, push to `main` | Jest, tsc, ESLint, Expo exports, bundle size, security audit |
| `rls-policy-check.yml` | PRs, push to `main`, schedule | Compares live RLS policies to `supabase/security/rls-manifest.json` |
| `shoal.yml` | nightly | Agent-driven QA swarm against a staging web build |

Migrations are **not** applied by CI. A migration that a function depends on
must be applied before that function is merged, so the merge order matters.
Each migration's header says which comes first.

## Stack and layout

- `app/` Expo Router screens (file-based routes). `app/screens/CreateBounty/`
  is the post composer, `app/in-progress/[bountyId]/` the job workspace,
  `app/wallet/` the wallet, `app/auth/` sign-up and sign-in, `app/admin/`
  the admin screens.
- `components/` shared UI. `components/accept-funding-gate.tsx` is the hire
  step (confirm from balance, or pay the shortfall and hire).
- `hooks/` React hooks. `hooks/use-wallet-deposit.ts` is the card / Apple Pay /
  Google Pay money-in path, used by both Add Money and the hire step.
- `lib/` client services, types, constants and copy (`lib/strings/`).
- `providers/` React context providers.
- `supabase/functions/` Deno Edge Functions: the real backend. Money lives in
  `wallet`, `payments`, `bounty-payments`, `bounty-checkout`, `completion`,
  `connect`, `webhooks` and `reconciliation`. Shared server code is in
  `supabase/functions/_shared/`.
- `supabase/migrations/` SQL migrations; `supabase/rollbacks/{production,staging}/`
  one `.down.sql` per migration; `supabase/staged/` migrations held back on
  purpose.
- `packages/` and `services/` are npm workspaces (`domain-types`,
  `api-client`, `services/api`). `server/` (Express) and `services/api`
  (Fastify) are older backends superseded by Edge Functions; don't add
  features there.
- `qa/shoal/` the nightly QA swarm; `e2e/` and `playwright.config.ts` web e2e;
  `scripts/` ops, checks and staging e2e scripts (`scripts/e2e-*-staging.mjs`).

## Commands

```bash
npm ci --legacy-peer-deps              # install, as CI does (postinstall applies patches/)
npm run build                          # build workspace packages (before tests and tsc)
npm start                              # Expo dev client
npm run lint                           # ESLint over app/ lib/ components/ hooks/ providers/
npx tsc --noEmit -p tsconfig.json      # app type check (CI gate)
node scripts/ci/tsc-tests-ratchet.mjs  # test-file type check, fails only on new errors
npm run type-check                     # workspace type checks
npm test                               # Jest, all suites
npm run test:ci                        # Jest as CI runs it (coverage, 2 workers)
npm run qa:shoal:test                  # Shoal's own unit tests
npm run env:check                      # validate env for APP_ENV
```

CI runs Node 20 and 22. Before calling a change done, run Jest, lint and tsc
(or read their results on the PR's CI run) and paste the summary lines in
the PR.

## Environments

- `APP_ENV` = `development` | `staging` | `production` selects config
  (`app.config.js`, `scripts/check-env.js`). Templates: `.env.example`,
  `.env.development.example`, `.env.staging.example`,
  `.env.production.example`. Never commit a real `.env`.
- The app calls Edge Functions at `<supabase url>/functions/v1`
  (`lib/config/api.ts`).
- Staging is where you test. `scripts/e2e-poster-golden-path-staging.mjs`
  and the other `scripts/e2e-*-staging.mjs` scripts drive real flows there.

## Migrations

- File name: `YYYYMMDDHHMMSS_short_name.sql`, newest last. Start with a
  header comment: why, what changes, apply order relative to any function
  deploy, and the rollback path.
- Add the matching `supabase/rollbacks/production/<name>.down.sql`.
- New or changed RLS policies also go in `supabase/security/rls-manifest.json`
  (rules in `scripts/rls-policy-check/rules.js`), or the RLS check fails.
- Test on staging. Production is applied only on the owner's go, with the
  exact command shown first. Check the production migration list before
  assuming a migration is live.

## Money

Priorities, in order: money and data safety, then the golden path (sign up,
post, offer, hire, complete, pay out), then accurate funnel tracking, then
new features that help a poster get a job completed.

- **Platform fee: 8%, taken from the hunter's side.** The poster pays exactly
  the listed amount; nothing is added on top. The one constant is
  `PLATFORM_FEE_PERCENT` in `supabase/functions/_shared/platform-fee.ts`; the
  app imports it through `lib/constants/fees.ts` (`PLATFORM_FEE_DISPLAY`,
  `calculateHunterEarnings`). Release functions refuse to run if the
  `PLATFORM_FEE_PERCENT` function secret is missing or differs. Changing the
  fee means changing the constant and the secret in every project together,
  with the owner's go. Where the server returns a fee, show that one.
- Fee math is in integer cents: round the fee half up to a cent, the hunter
  gets the remainder, fee + net = amount.
- **Wallet rule:** `profiles.balance` is everything a user can spend;
  `profiles.withdrawable_balance` is the part earned from completed bounties.
  Card deposits are spend-only; only bounty earnings can be withdrawn. See
  `supabase/functions/_shared/wallet-balances.ts` and migration
  `20261203120000_wallet_two_balances.sql`. Self-serve "return to card" is
  off (`WALLET_SELF_REFUND_ENABLED` unset).
- Funding: bounties default to `funding_mode = 'at_accept'`: the poster is
  charged when they hire, not when they post.
- Balance changes happen only in SQL functions or in Edge Functions using the
  service role, never from the client. Keep idempotency keys on anything that
  moves money.
- Old fee numbers in `docs/` (5%, 10%) are history, not fact.

## Metrics and internal accounts

Leave internal and test data out of every count: filter on
`profiles.is_internal` and `bounties.is_test`. A signup or download is not
success; a funded bounty that gets claimed, completed and paid is.

## Pull requests

- Branch from `main`, one task per PR, opened as a draft. Fill in
  `.github/PULL_REQUEST_TEMPLATE.md`.
- Paste the Jest, lint and tsc summary lines in the PR.
- Never merge your own PR; the owner merges.
