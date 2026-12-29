# Marketing attribution

Which click produced a signup, how sure we are, and where that is written.

## The pipeline

```text
website / guerilla / share link
  └─ app-link            records marketing_clicks (click_id, utm_*, ip_hash, posthog_distinct_id)
       └─ store           Android: click_id rides in the Play Install Referrer
                          iPhone:  website copied https://www.bountyfinder.net/?install=<click_id>
            └─ first app open   captureInstallHandoff() pins referrer / clipboard click id
                 └─ first authenticated session
                      └─ marketing-attribute → fn_claim_install_attribution → marketing_attribution
                                              → PostHog $identify (web person → user), deterministic only
web sign-in (/bounty) ──────┘ platform: 'web', first touch + PostHog id from the same browser
```

Every first session writes a row, `unattributed` included, so coverage is measurable from
`marketing_attribution` alone.

## Match methods

| `match_method`         | Evidence                                                        | Confidence |
| ---------------------- | --------------------------------------------------------------- | ---------- |
| `play_referrer`        | Play Install Referrer (click id and/or UTMs; organic Play installs report `google-play / organic`) | 1.0 |
| `clipboard_handoff`    | iOS: the click id the website copied, read back on first open   | 1.0        |
| `web_session`          | Signed up in the browser that visited the site                  | 1.0        |
| `branch_deferred_link` | Branch, only if Branch reports `match_guaranteed`               | 1.0 / 0.6  |
| `fingerprint`          | Same daily IP hash + OS within 24 h                             | 0.3–0.7    |
| `unattributed`         | Nothing                                                         | 0          |

`marketing_attribution.attribution_reportable` is false for any match below 0.9. The reporting
views (`v_marketing_user_outcomes`, `v_marketing_campaign_performance`) and `rpc_marketing_report`
filter on it, the app never puts a non-reportable source on the PostHog person, and the server
never merges PostHog persons on one. Fingerprint rows are kept as leads only.

The rules live in `supabase/functions/_shared/install-attribution.ts` and are unit-tested in
`__tests__/unit/install-attribution.test.ts`.

## False referrers

The website writes an untagged visit's referrer hostname into `utm_source`, so returning from
Stripe Checkout used to look like a visit sent by `checkout.stripe.com`. `parseFirstTouch` drops
Stripe, Google and Apple sign-in, and our own hosts (and their subdomains), which leaves a direct
visit: `web_session` with no source. A tagged visit keeps its `utm_source` whatever the referrer.

Rows written before this are not corrected. Exclude the one known row in reports with
`first_utm_source is distinct from 'checkout.stripe.com'`.

## PostHog person properties

`marketing-attribute` sets these on the Supabase user id after every successful claim, on every
platform, read from the stored row:

| Property             | Value                                                                        |
| -------------------- | ---------------------------------------------------------------------------- |
| `attribution_status` | `known`: a campaign source, a click match at 0.9 or above, or the Play Store |
|                      | `inferred`: a match below 0.9, never reported as a source                    |
|                      | `unknown`: it ran and found nothing, direct web visits included              |
| `attribution_method` | the row's `match_method`                                                     |
| `install_source`     | `$set_once`, only when `known`, never a false referrer                       |

No `attribution_status` at all means the function has not run for that person since this shipped.

## Android referrer state

Each signed-in call logs `{"evt":"install_referrer","os":...,"referrer_state":...}`. Join it to the
`install_attribution` line on `execution_id`.

| `referrer_state` | Meaning                                                                          |
| ---------------- | -------------------------------------------------------------------------------- |
| `missing`        | The app sent none. A Play timeout or error looks the same: the app sends nothing |
| `not_set`        | Play answered `(not set)`                                                        |
| `organic`        | Play's `google-play / organic`                                                   |
| `click`          | Carries an app-link click id                                                     |
| `campaign`       | Carries UTMs, no click id                                                        |
| `unrecognized`   | Play answered with nothing we read, such as a bare `gclid`                       |
| `not_applicable` | iPhone or web                                                                    |

## iOS clipboard handoff

On an iPhone App Store tap the website copies `https://www.bountyfinder.net/?install=<click_id>`.
On first open the app first asks `marketing-attribute` (`action: 'probe'`, anonymous) whether an
unclaimed iPhone click came from its IP in the last day, and only then reads the clipboard, which
is when iOS shows its paste prompt. Organic installs never see the prompt. Switch it off with
`IOS_CLIPBOARD_HANDOFF` in Bounty-landing-page `assets/app.js`.

## Links

Public CTAs point at `app-link`, either directly (the website, so the query string survives) or
through `https://bountyfinder.net/r/<source>/<campaign>` (Cloudflare `_redirects`). The website
adds `utm_*` (the visitor's first touch), `ph` (PostHog distinct id) and `cid` (click id).

If `BRANCH_KEY` is unset (true as of 2026-10-21), `app-link` redirects by user agent: iOS to the
App Store, Android to Play with the referrer, anything else to `PUBLIC_MARKETING_ORIGIN`.

## Required configuration

- Supabase Edge Functions: `POSTHOG_PROJECT_API_KEY`, `ATTRIBUTION_IP_SALT` (shared with the `go`
  redirector so either one's clicks match)
- Optional: `BRANCH_KEY`, `POSTHOG_HOST`, `PUBLIC_MARKETING_ORIGIN`
- Migration `20261021180000_install_attribution_writer.sql`

`20260808000000_add_posthog_person_property_sync.sql` was never applied to production and nothing
calls its `claim_marketing_attribution`. Calling it is what silenced attribution from 2026-09-09
to 2026-10-21.

## Weekly numbers

[analytics/poster-by-source.sql](analytics/poster-by-source.sql) is the one query for "where do
posters come from". It shows the observed source and the self-reported source in separate columns,
with the funnel for each pair. The reading rules are at the top of the file.

## Silent breakage alert

The app never shows an attribution failure, so a broken writer is invisible unless something counts
the rows. The ops-alert check `attribution-writes-daily` does: it fires when a finished UTC day had
at least one external signup and none of that day's signups has a `marketing_attribution` row. It
looks at the last finished day and moves to the next one at 06:00 UTC. It appears in Admin > Command
Center and pages the `admin_recipients` list like every other ops alert.

```sql
-- what the check sees, day by day (read-only; run as the owner in the SQL editor)
select c.* from generate_series(current_date - 30, current_date - 1, interval '1 day') d
cross join lateral fn_attribution_write_check(d::date) c
where c.signups > 0 order by c.day desc;
```

- A row counts for the day the person signed up, whenever it was written, so an old bad day can look
  healthy later if those people open the app again.
- Website guest checkout creates an account with no row until the person signs in. A day with only
  guest-checkout signups fires, and the alert says so.
- It comes from `20261215150000_attribution_write_alert.sql`. Nothing runs until that is applied.

## Checking it works

```sql
-- new rows every day
select attributed_at::date, match_method, count(*) from marketing_attribution
where attributed_at > now() - interval '7 days' group by 1, 2 order by 1 desc;

-- share of new profiles with a reportable, deterministic row
select count(*) profiles,
       count(*) filter (where a.match_confidence >= 0.9) deterministic,
       count(*) filter (where a.match_confidence >= 0.9 and a.first_utm_source is not null) with_source
from profiles p left join marketing_attribution a on a.user_id = p.id
where not coalesce(p.is_internal, false) and p.created_at > '<release time>';
```

## Self-reported source

iPhone installs from App Store search carry no referrer, so the app also asks "How did you hear
about Bounty?" The answer is what the person said, not what was observed. It is stored on its own
and must always be labelled self-reported in a report. Never merge it into `marketing_attribution`.

| Where | What |
| --- | --- |
| `acquisition_self_reports` | One row per user: `source`, `surface`, `answered_at`. The first answer stands. |
| PostHog person property `self_reported_source` | The stored value, set once, after the row is saved. |
| `lib/onboarding/acquisition-question.ts` | Options, when to ask, the save. |

It is asked right after role select (`surface = 'onboarding'`). After a post (`surface = 'first_post'`)
it is asked of any account with no saved answer, including one that never saw the onboarding
question: until a store build carries it, the question only arrives by over-the-air update, which
loads after onboarding. Each surface shows at most once per
account on a device. A failed save is logged and dropped, never retried.
There is no Skip. "Don't remember" is saved as `dont_remember`: leave it out of source shares.

```sql
-- self-reported source of real accounts, by role
select p.primary_role, s.source as self_reported_source, count(*)
from acquisition_self_reports s join profiles p on p.id = s.user_id
where not coalesce(p.is_internal, false)
group by 1, 2 order by 3 desc;
```
