# Error Handling Standard

How Bounty represents, shows, records and recovers from failures. The goal is
that every meaningful failure is honest to the person who hit it and visible to
the people who can fix it.

## The error model: `lib/utils/app-error.ts`

Every catch block that does more than rethrow should turn what it caught into
an `AppError`:

```ts
import { normalizeError } from '../lib/utils/app-error'; // relative to your file

const appError = normalizeError(err, {
  operation: 'bounty.publish',   // what was being attempted
  workflow: 'bounty',            // payment | bounty | application | messaging | completion | withdrawal | auth | onboarding
  kind: 'write',                 // read | write | payment
  userMessage: "Your bounty wasn't published. Your information is still here. Please try again.",
});
```

`normalizeError` accepts anything a catch block can receive: supabase-js
`PostgrestError` / `AuthError`, the objects `invokePayments` throws, Stripe SDK
errors, `AbortError`, plain strings. For a supabase-js `FunctionsHttpError`, call
`await unwrapFunctionsError(error)` first so the server's code, message and
request id are read from the response body.

| Field | Meaning |
|---|---|
| `code` | Stable, machine-readable: the backend, Stripe or Postgres code when there is one |
| `category` | One of the 14 categories below |
| `severity` | `info` · `warning` · `error` · `critical` → priority P3 · P2 · P1 · P0 |
| `title`, `message`, `action` | What the user sees. Never raw server, database, Stripe or SDK text |
| `diagnostic` | Technical detail for logs. Redacted. Never rendered |
| `outcome` | `failed` · `unknown` · `cancelled` (see below) |
| `retryable` | Whether offering "Try again" is safe |
| `operation`, `workflow` | Where it happened |
| `correlationId` | The backend request id when there is one, otherwise generated. Logged everywhere the error goes |

### Categories

authentication · authorization · validation · network · server · database ·
payment · storage · messaging · third_party · rate_limit · unavailable
(not found / expired) · conflict (already changed, duplicate) · unknown.

Pass `category: 'storage'` / `'messaging'` / `'third_party'` when the error
itself only says "server" or "unknown"; a specific cause (network, auth,
validation) always wins.

### Outcome: failed, unknown, cancelled

- **failed** — it did not happen. Offering "Try again" is safe when `retryable`.
- **unknown** — it may have happened. A write or payment whose connection
  dropped after the request was sent is `unknown`, never `failed`. Do not offer a
  blind retry, do not say whether money moved. Re-read the real state (the
  PaymentIntent, the wallet, the bounty) and offer "Check status". A write that
  carried an idempotency key the server dedupes on may be retried
  (`idempotent: true`).
- **cancelled** — the user closed a sheet or sign-in prompt. Not an error: show
  nothing, record nothing.

Money rule: **only state a charge, refund, payout or funding result that was
verified against Stripe or the authoritative backend row.** "Nothing was
charged" is only allowed when that was checked.

## Showing errors: `lib/utils/present-error.ts`

```ts
import { handleError } from '../lib/utils/present-error';

catch (err) {
  handleError(err, { operation: 'message.send', workflow: 'messaging', kind: 'write' }, {
    onRetry: () => send(text),
    screen: 'chat-detail',
  });
}
```

`handleError` = normalize + report + show. `presentError(appError, options)`
when you already have one.

| Situation | Surface |
|---|---|
| Invalid field input | **Inline**, next to the field (`appError.message`). Not a toast, not a dialog |
| An action failed and can simply be repeated | **Toast** with a "Try again" action (`showToast({ action })`) |
| The screen's main content failed to load, nothing to show | **Full-screen** `<ErrorState error={appError} onRetry={reload} />` — never an empty state like "No messages yet" |
| A refresh failed but older content is on screen | Keep the content; **banner** (`ErrorBanner`) or toast. Never replace content with "not found" |
| Outcome unknown (payment, hire, withdrawal) | **Dialog** with "Check status" |
| Session expired | **Dialog** with "Sign in" |
| User cancelled | Nothing |

Dialogs are for decisions only. `Alert.alert` does nothing on react-native-web,
so `presentError` falls back to a toast there.

### Copy

- Say what happened and what to do next, in plain words.
- Say what was kept: "Your information is still here."
- Never show `error.message` from Postgres, PostgREST, GoTrue, Stripe, an edge
  function or a fetch wrapper. `getUserFriendlyError` and `normalizeError` strip
  known technical shapes; human sentences a service throws on purpose still
  pass through.

| Case | Message | Action |
|---|---|---|
| Network | We couldn't connect. Check your internet connection and try again. | Try again |
| Session expired | Your session has expired. Please sign in again to continue. | Sign in |
| Publish failed | Your bounty wasn't published. Your information is still here. Please try again. | Retry |
| Payment unknown | We couldn't confirm this payment yet. Check your wallet before trying again. | Check status |
| Message failed | Your message wasn't sent. Please try again. | Retry |
| Unexpected | Something went wrong. We've logged the issue. Please try again. | Try again |

## Recording errors: `lib/services/monitoring.ts`

`reportError(appError, { screen, recovery })` (called for you by
`presentError`) writes one structured row to `client_logs` through
`write_client_log`, and sends `error`/`critical` to PostHog error tracking with
the same `correlation_id`. Use it directly for failures you handle without
showing (background sync, realtime drops).

Each row (`metadata.schema = 'app_error_v1'`): code, category, severity,
priority, outcome, workflow, operation, screen, correlation_id, status,
retryable, recovery, redacted diagnostic, environment, platform, and the
signed-in user id (set server-side).

- **Not recorded remotely:** cancellations, validation errors, not-found. They
  are expected, not incidents.
- **Deduplicated:** the same code + operation + outcome within 30 s is one row;
  the next row carries `suppressed_since_last`.
- **Redacted on the device** (`lib/utils/log-redaction.ts`): tokens, JWTs,
  Stripe secrets and keys, passwords, card numbers, emails and phone numbers are
  removed by key name and by shape. UUIDs are kept so rows can be traced.
- **Never throws.** A monitoring failure must not break the app.

Uncaught exceptions are captured by PostHog autocapture and also written to
`client_logs` by `lib/error-handling.ts`; fatal ones show fixed copy, never the
exception text.

## Operating: Admin → App Errors

`app/admin/errors.tsx` groups `client_logs` by failure (code + workflow +
operation): occurrences, signed-in people affected (a count), first and last
seen, last correlation id, screen, platform, redacted diagnostic. Open,
investigating and returned-after-resolve failures sort first, P0 above P1.
Triage (investigating / resolved / ignored) is stored in
`client_error_triage`. A resolved failure that happens again is flagged.

To investigate one occurrence: take the correlation id from the row and search
`client_logs` (`metadata->>'correlation_id'`), PostHog (`correlation_id`
property) and the edge function logs (`x-request-id` / `requestId`).

## Retries and idempotency

- Reads: retry with backoff where it helps; show the last good data meanwhile.
- Writes and payments: no automatic retry unless the request carries a stable
  idempotency key the server dedupes on. Keys belong to the user's intent
  (bounty + amount, withdrawal amount + destination), not to an attempt, and are
  kept until a definite outcome.
- Never wrap a Stripe confirm in a retry loop: read the PaymentIntent back
  instead.
- Every money-moving request has a timeout; a timeout is an `unknown` outcome.
- `fetchWithTimeout` resends a POST/PUT/PATCH/DELETE only when the caller
  passes `retries`; GETs keep the default retries.

### The offline queue

`lib/services/offline-queue-service.ts` holds posts, messages and
notification actions taken offline. Each item records the user who queued it.
The queue sends only the signed-in user's items (AuthProvider reports who that
is), sends nothing until it knows, drops items another account left on the
device, and is cleared at sign-out. An item it stops retrying is reported with
`recovery: 'gave_up'`.

## Reads: "couldn't load" is not "not found"

Several readers answer `null` for a failed read as well as for a missing row.
Where `null` would be shown as "not found" or "no longer available", pass the
reader's `throwOnError` option (`bountyService.getById(id, { throwOnError: true })`,
`refreshFromApi(token, { throwOnError: true })` for a refresh the person asked
for) and show `normalizeReadError(err).message` with Try again. Keep the cached
content on screen when a refresh fails.

## Notifications

`process-notification` records channel failures on the outbox row's
`delivery_errors`: push per recipient, a failed bell insert (`channel: 'in_app'`,
retried on a later pass of a failed row), and email fan-out that failed or had
no provider. A failed bell insert or email does not mark the row failed, because
a retry would resend push to people who already got it.

## Checklist for a new screen or service

- [ ] supabase-js `{ error }` is checked on every call (it does not throw)
- [ ] "load failed" is distinguishable from "empty" and from "not found"
- [ ] user input survives a failed submit
- [ ] the submit button is single-flight
- [ ] no success shown before the server confirmed it
- [ ] money/hire/withdrawal timeouts are `unknown`, with "Check status"
- [ ] errors go through `handleError` / `presentError` / `reportError`
- [ ] no raw `error.message` in `Alert.alert` or `setError`
- [ ] a check that refuses a save throws (so the form stays open with the
      input), never shows an alert and returns
- [ ] an edge function returns fixed copy or a machine code, never a
      database, Stripe or exception message
