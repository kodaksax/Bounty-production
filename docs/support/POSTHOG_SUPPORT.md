# PostHog Support in Bounty

How people reach the Bounty team, and how the team answers, with PostHog
Support (the Conversations product) as the one inbox.

## How it fits together

```
 iOS / Android / Expo web app                 bountyfinder.net (/manage "Get help")
   components/support/*                          poster-web  POST /support
   lib/services/support-service.ts                 │ opens a support case (as before)
        │  Supabase access token, or a guest        │ and a PostHog ticket (background)
        ▼  session id when signed out               ▼
 support-conversations (edge function) ──────► PostHog widget API
   verifies the token, signs the identity        /api/conversations/v1/widget/*
   HMAC-SHA256(identity secret, user id),        (the same endpoints posthog-js uses)
   adds job / role / platform context,
   rate-limits, records public.support_tickets
                                                     │ team replies in PostHog
                                                     ▼
                          PostHog Workflow on $conversation_message_sent
                                                     │ HTTP POST + shared secret
                                                     ▼
                                   support-reply-webhook (edge function)
                                     push + in-app row (notifications_outbox,
                                     type support_reply -> /support/<ticket>)
                                     and an email (at most 1 per ticket / 30 min)
```

Why a server proxy instead of the SDK in the app: `posthog-react-native` has no
conversations API (checked up to 4.90.1); only `posthog-js` has one, as a
browser widget. Calling the widget API from the server also keeps the identity
hash off devices.

What protects a conversation: the identity hash (signed-in) or the device's
random guest session id (signed out). PostHog's "Allowed domains" setting only
limits where the browser widget renders; the API answers any origin.

Support is for the Bounty team only. Poster and hunter keep using the job chat.

## PostHog dashboard (Support > Settings)

1. **Identity verification secret.** Generate it. Store it only as the Supabase
   secret `POSTHOG_SUPPORT_IDENTITY_SECRET` (both projects: staging and
   production share one PostHog project). Never in the app, the website or a
   log. Rotation keeps the old secret valid for 48 hours; "Expire now" revokes it.
2. **In-app widget: leave it off.** No surface renders PostHog's widget: the
   app uses its own screens, and the website's CSP (`style-src 'self'`) blocks
   the widget's injected stylesheet. Turning it on would show a second,
   unbranded button on bountyfinder.net.
3. **Allowed domains.** Set `bountyfinder.net`, `www.bountyfinder.net` and
   `bountyfinder.app`. It does not secure the API (see above) but keeps the
   widget from rendering anywhere else if it is ever switched on.
4. **Email channel.** Add `support@bountyfinder.app`, forward that mailbox to
   the forwarding address PostHog gives, and add its SPF and DKIM records.
   Before forwarding, check where these already send, because each would start
   opening tickets:
   - the Reply-To on notification emails (replies from users: wanted);
   - `SUPPORT_ALERT_EMAIL` for internal support-case alerts (should not be the
     forwarded address, or internal alerts become customer tickets);
   - the contact-support fallback form (arrives from the notifications sender
     with Reply-To set to the user).
5. **Slack.** "Add SupportHog to Slack", `/invite @SupportHog` in the support
   channel. New tickets post there; replies in the thread sync to the ticket.
6. **GitHub.** Do not monitor `kodaksax/Bounty-production`: it is public, and a
   monitored repo turns every issue into a ticket (and issue comments carry
   the team's replies). Escalate technical problems by hand into a **private**
   repo, quoting the ticket number and job id only, never the customer's
   message, name or email.
7. **Workflow for reply notifications.** Workflows > New, trigger
   "Ticket message sent – team reply" (`$conversation_message_sent`), action
   HTTP webhook:
   - URL: `https://<project-ref>.supabase.co/functions/v1/support-reply-webhook`
   - Method `POST`, header `X-Support-Webhook-Secret: <SUPPORT_WEBHOOK_SECRET>`
   - Body:
     ```json
     {
       "ticket_id": "{event.properties.ticket_id}",
       "message_id": "{event.properties.message_id}",
       "message_content": "{event.properties.message_content}",
       "author_type": "{event.properties.author_type}"
     }
     ```
   One workflow per Supabase project if staging is to receive replies too (the
   webhook ignores tickets it has no row for, so pointing both at one project
   is harmless but staging users would get no notification).

## Supabase secrets

| Secret | Where | Notes |
| --- | --- | --- |
| `POSTHOG_SUPPORT_IDENTITY_SECRET` | support-conversations, poster-web | Required. Unset = chat unavailable; the app falls back to the email form. This is the kill switch. |
| `SUPPORT_WEBHOOK_SECRET` | support-reply-webhook | Required for reply notifications. Long random value, same as the workflow header. |
| `POSTHOG_PROJECT_API_KEY` | already set | Used to read the conversations token from PostHog's public remote config. |
| `POSTHOG_CONVERSATIONS_TOKEN` | optional | Overrides the remote-config token. |
| `RESEND_API_KEY`, `NOTIFICATION_FROM_EMAIL`, `SUPPORT_TO_EMAIL` | already set | Reply emails. |

## Deploy order

1. Apply `supabase/migrations/20261202120000_posthog_support_tickets.sql`
   (tables, admin RLS, `support_reply` notification type).
2. Deploy `support-conversations`, `support-reply-webhook`, `poster-web` and
   `process-notification` (both new functions have `verify_jwt = false` in
   `config.toml`; pass `--no-verify-jwt` on a manual deploy).
3. Set the secrets, then create the workflow.
4. Ship the app change (JS only, OTA-safe).

Until step 3, every new path is inert: the functions report the chat
unavailable and the app shows the existing email form.

## Checking it works

Each step names the row or event that must appear.

| Step | Expect |
| --- | --- |
| Open Help & Support > Message Bounty support | `support_opened` with `available: true` |
| Send a first message about a job | `support_ticket_created`; a `support_tickets` row with `bounty_id`; PostHog `$conversation_ticket_created` |
| Reply from the PostHog inbox | `support_tickets.team_reply_count` +1; a `notifications_outbox` row with `data.type = 'support_reply'`; server event `support_message_received` |
| Open the reply | `support_ticket_viewed`, then `support_ticket_marked_read`; the bell row is marked read |
| Sign in on a second device | Same conversations listed |
| Sign out, sign in as someone else | None of the first account's conversations |

## Measuring

- Conversations created, by entry point / role / platform / app version:
  `support_tickets` (or `support_ticket_created` events).
- Time to first response and unresolved conversations: PostHog's own
  `$conversation_*` events (see the measuring-support-inbox-health skill in the
  PostHog MCP).
- Support around abandoned jobs: join `support_tickets.bounty_id` to
  `bounties.status` (`bounty_status_at_open` against the status now).
- Errors: `support_error` by `action` and `code`.

## Not built

- **Guest recovery by email.** PostHog emails a restore link that opens a
  browser page; no app link path for it exists in the shipped binaries
  (Android intent filters are native). Signed-in people do not need it.
- **Attachments.** The widget API takes text only.
