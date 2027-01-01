# Directory readiness: Claude and ChatGPT

Checked 2026-12-29 against the Claude connector submission guide and
pre-submission checklist (claude.com/docs/connectors/building/submission,
/review-criteria) and OpenAI's MCP plugin review requirements and submission
guidelines (developers.openai.com/plugins/deploy/app-review,
/apps-sdk/app-submission-guidelines). Submitting is the owner's call.

## Already met by agent-api

| Requirement | Claude | ChatGPT | Status |
|---|---|---|---|
| Remote server over HTTPS, Streamable HTTP | yes | yes | Done (needs deploy) |
| Every tool has a `title` | yes | yes | Done |
| `readOnlyHint` / `destructiveHint` on every tool | yes | yes | Done |
| `openWorldHint` explicit on every tool | — | yes | Done (true only on `create_checkout_link`) |
| Read and write split into separate tools | yes | yes | Done |
| Tool names 64 characters or fewer | yes | — | Done |
| Descriptions say what the tool does, no instructions to the model | yes | yes | Done |
| Actionable errors, not bare "Bad Request" | yes | yes | Done |
| Data minimization (no ids, names, exact places) | yes | yes | Done |
| No money transfer by the connector | yes | yes | Done: a person enters their card on Stripe |
| No auth needed for public data | yes | yes | Done |

## Still needed before submitting

1. **Our own domain.** Claude reviewers expect the server's domain to match
   the service, and ChatGPT wants a public domain. Put something like
   `mcp.bountyfinder.net` in front of the function, then set
   `AGENT_API_PUBLIC_URL` and `AGENT_BOUNTY_PAGE_BASE` (the per-bounty link is
   a supabase.co address today).
2. **Deploy and test as a custom connector** in Claude and in ChatGPT
   developer mode, and in the MCP Inspector. Both portals ask you to confirm this.
3. **Privacy policy update.** bountyfinder.net/privacy must say what the agent
   surface collects: the payer email and post text sent through an assistant,
   and tool-call analytics (tool, client name, success; no text or emails).
   ChatGPT rejects a policy that misses a category.
4. **Public docs page** on bountyfinder.net ("Use Bounty from your AI
   assistant"), with setup steps and the server address.
5. **Listing materials:** icon, name (ChatGPT discourages a bare dictionary
   word, so "Bounty: local help" or "Bountyfinder"), one-liner, description,
   categories, support contact (support@bountyfinder.app).
6. **Test prompts and expected answers** (ChatGPT): for example "Find paid
   tasks near Silver Spring, MD" and "Draft a post: haul 6 bags of leaves in
   Takoma Park on Saturday for $45".
7. **OpenAI business verification** for Bounty Inc.

8. **Sign-in for the phase 2 tools.** Both directories test signed-in tools
   with a reviewer account. Needs the OAuth server on (AGENT_API.md, "Turning
   sign-in on"), a demo poster account without two-step sign-in, and a test
   bounty with an applicant on it. The public tools work without it.

## Open questions for review

- **ChatGPT and checkout links.** OpenAI's guidelines say a plugin may not
  link directly to a checkout or transactional page, and elsewhere point to
  external checkout on your own domain. `create_checkout_link` returns a
  Stripe Checkout URL. Safer for ChatGPT: return a bountyfinder.net page that
  shows the post and sends the person to Stripe from there. That needs a page
  on the website.
- **ChatGPT and services.** Their commerce rules allow physical goods and bar
  digital products or services. Whether in-person local help counts is not
  stated; ask OpenAI before submitting.
- **Location.** ChatGPT asks plugins not to request precise location. Search
  takes a city, neighborhood or ZIP; only a post asks for an address, which
  the person gives for their own job.
