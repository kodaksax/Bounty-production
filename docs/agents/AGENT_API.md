# Agent API (MCP server + REST)

`supabase/functions/agent-api` makes Bounty usable by AI agents without the app
or website. One set of task-shaped tools is offered as:

| Surface | Path (under the function URL) |
|---|---|
| MCP server, Streamable HTTP, stateless | `POST /mcp` |
| REST | `/v1/...`, described by `/openapi.json` |
| Plain-text guide | `/llms.txt` |
| Index | `/` |

The function URL is `<SUPABASE_URL>/functions/v1/agent-api` until a Bounty
domain (for example `mcp.bountyfinder.net`) is put in front of it. Set
`AGENT_API_PUBLIC_URL` when that happens so the documents name it.

## Phase 1 tools (no sign-in)

| Tool | REST | Writes? |
|---|---|---|
| `find_bounties_nearby` | `GET /v1/bounties?near=…` | no |
| `get_bounty` | `GET /v1/bounties/{id}` | no |
| `draft_bounty_post` | `POST /v1/drafts` | no |
| `create_checkout_link` | `POST /v1/checkout-links` | a `pending_bounties` row and a Stripe Checkout session, through `bounty-checkout` |
| `get_post_status` | `GET /v1/posts/{post_id}` | no |

Every answer is structured, with `next_actions`. Errors carry `code`, `message`,
`fix` and `retryable`. On MCP, tool failures come back as results with
`isError: true` so the model can read the fix.

## Phase 2 tools (signed-in poster)

| Tool | REST | Writes? |
|---|---|---|
| `list_my_bounties` | `GET /v1/me/bounties` | no |
| `get_my_bounty` | `GET /v1/me/bounties/{id}` | no (poster-web stamps `poster_interacted_at` on pending requests, as the website does) |
| `decline_applicant` | `POST /v1/me/requests/{request_id}/decline` | one `bounty_requests` row to `rejected`, through poster-web as the user |

- **Sign-in:** OAuth 2.1 with Supabase Auth as the authorization server. The
  function publishes RFC 9728 metadata at
  `/.well-known/oauth-protected-resource` and answers a signed-out call to a
  sign-in tool with HTTP 401 and `WWW-Authenticate: Bearer
  resource_metadata="…"`, which tells an MCP client to run the sign-in and
  retry. A token that Supabase Auth rejects gets 401 `invalid_token`.
- **Acts as the person:** every call goes to `poster-web` with the person's
  own token, so the same ownership checks and row security apply as on
  bountyfinder.net/manage. The service role is never used for these tools.
- **No money moves:** hiring (can charge a saved card) and confirming work
  done (releases the helper's payment) are not tools. `get_my_bounty` returns
  a `hire_url` for each pending applicant on an open task and a
  `confirm_done_url` when the helper reports the work done. Both open the
  poster dashboard, which signs the person in; links carry ids and tags only.
- Applicants are returned without their account id or photo. Applicant
  messages and work reports are labelled as user-written data.

### Turning sign-in on (owner steps, production)

1. Supabase dashboard > Authentication > OAuth Server: enable it, set the
   authorization path to the consent page on bountyfinder.net (for example
   `/oauth/consent`), and allow dynamic client registration so Claude and
   ChatGPT can register themselves.
2. Publish the consent page on bountyfinder.net (Bounty-landing-page repo).
   It calls `supabase.auth.oauth.getAuthorizationDetails`, then
   `approveAuthorization` or `denyAuthorization`.
3. Finish the server-side review of what tokens issued to third-party apps
   may do, agreed with the owner, before step 1 goes live.
4. Set `WEB_MANAGE_BASE` on agent-api only if the dashboard moves.

## Protocol

- Dual-era: answers the 2026-07-28 per-request `_meta` form (and checks the
  `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers against the
  body), and the 2025-03-26 to 2025-11-25 `initialize` handshake. No
  `Mcp-Session-Id` is ever minted; every request stands alone.
- `server/discover` is implemented. GET and DELETE on `/mcp` answer 405.
- Browser `Origin`s other than claude.ai, chatgpt.com, bountyfinder.net and
  localhost are refused (add more with `AGENT_API_ALLOWED_ORIGINS`).

## Money and safety

- No tool charges a card or moves money. `create_checkout_link` forwards to
  `bounty-checkout`, which returns a Stripe page where a person saves their own
  card (`web_card_at_post_enabled`), and they are charged at hire. With the
  switch off, Checkout takes payment up front, still entered by the person.
- Agent posts take the same path as website posts: Stripe, then `webhooks`,
  then `fn_create_bounty_from_pending*`, so the same triggers and moderation
  apply. `draft_bounty_post` is stricter than the app on one point: it refuses
  phone numbers and emails in a post.
- Fee shown is from `_shared/platform-fee.ts` (8%, from the helper).
- Search results drop `poster_id`, `username`, `avatar` and the approximate
  coordinates that `search_bounties_nearby` returns. Exact addresses are never
  returned. Poster text is cleaned of hidden characters and labelled as
  user-written data.
- Retries: the same post (same email, text, amount, type and place) asked for
  again while its Checkout session is still open returns that session's link.
- Rate limits: 120 reads a minute and 10 checkout links per 10 minutes per IP,
  per function instance, on top of `bounty-checkout`'s 10 posts per email per
  hour. A shared limiter would need a table.

## Counting agent posts

`pending_bounties.source` is `agent_mcp:<client>` or `agent_rest:<client>`.
Funded, completed and paid agent posts:

```sql
select
  count(*)                                              as links_created,
  count(*) filter (where pb.status = 'created')         as posted,
  count(*) filter (where b.status = 'completed')        as completed,
  count(*) filter (where b.status = 'completed' and exists (
    select 1 from public.wallet_transactions wt
    where wt.bounty_id = b.id and wt.type = 'release'))  as paid
from public.pending_bounties pb
left join public.bounties b on b.id = pb.resulting_bounty_id
left join public.profiles p on p.id = b.poster_id
where pb.source like 'agent_%'
  and coalesce(p.is_internal, false) = false
  and coalesce(b.is_test, false) = false;
```

Releases on the v2/v3 payment paths may be recorded in `bounty_payments`
rather than `wallet_transactions`; check both before relying on the
`paid` column. Tool calls are also sent to PostHog as `agent_tool_called`
(tool, transport, client, ok, error code; no text or emails).

## Testing

Unit tests: `__tests__/unit/agent-api-logic.test.ts`. A real client can be
pointed at a running function with the official MCP SDK
(`StreamableHTTPClientTransport`) or the MCP Inspector.
