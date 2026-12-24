# From posting to managing

Does a poster who publishes a bounty go on to manage it without help?

## Primary metric

**Share of published bounties whose poster manages that bounty within 7 days.**

Count bounties, not people, and join every step on `bounty_id`.

"Manages" means at least one of these for the same `bounty_id`, after
`bounty_published`:

| Event | Filter | What it shows |
| --- | --- | --- |
| `job_workspace_viewed` | `just_posted = false`, `side = posted` | Came back to the bounty's page on their own |
| `workspace_primary_tapped` | `side = posted`, `action` not `done` or `back_to_jobs` | Did the next step on that page |
| `application_viewed` | none | Looked at someone who applied |
| `application_accepted`, `application_declined` | none | Answered an application |
| `bounty_details_added` | none | Added or changed details |

The page the composer opens (`just_posted = true`) and the My Jobs card behind
it do not count: everyone who taps "View my bounty" gets both without choosing
to manage anything.

## Funnel

| Step | Event | Filter |
| --- | --- | --- |
| 1 | `bounty_published` | none |
| 2 | `posted_confirmation_viewed` | none |
| 3 | `posted_confirmation_tapped` | `action` = `manage` or `see_applicants` |
| 4 | `job_workspace_viewed` | `just_posted = false` |
| 5 | `application_viewed` | bounties with an application only |
| 6 | `application_accepted` | none |
| 7 | `bounty_completed` | none |

Exclude `is_internal = true` and `app_env = staging`, and set
`filterTestAccounts`, as in `POSTER_ACTIVATION_FUNNEL.md`.

## New events

| Event | Fires | Properties |
| --- | --- | --- |
| `posted_confirmation_viewed` | "Your bounty is live." is on screen after the celebration. Once per bounty | `bounty_id`, `funded`, `is_complete` |
| `posted_confirmation_tapped` | A button on that screen | `bounty_id`, `action` (`manage`, `see_applicants`, `add_detail`, `post_another`), `seconds_since_viewed` |
| `job_workspace_viewed` | The poster's page for one bounty is on screen. Once per stage per visit | `bounty_id`, `side`, `screen_id`, `just_posted` |

None carries a title, a name, an address or message text.

There is no "abandoned" event. An abandoned handoff is a
`posted_confirmation_viewed` with no `posted_confirmation_tapped` and no
`job_workspace_viewed` for the same bounty within 24 hours.

## Questions already answered by existing events

| Question | Event |
| --- | --- |
| Was it published? | `bounty_published` |
| Was My Jobs opened? | `featured_job_viewed` (`side = posted`) |
| Did they switch between bounties? | `job_switched` |
| Was applicant review opened? | `application_viewed` |
| Was a hunter hired? | `application_accepted` |
| Did payment stop a hire? | `accept_blocked_by_payment` |

## Secondary metrics

- Time from `bounty_published` to the first managing event above.
- Time to find the bounty: `bounty_published` to the first
  `job_workspace_viewed` with `just_posted = false`.
- Review rate: bounties with `application_viewed` / bounties with
  `application_submitted`.
- Hire rate: `application_accepted` / bounties with `application_viewed`.
- Completion rate: `bounty_completed` / `application_accepted`.
- Repeat posters: people with a second `bounty_published` within 30 days.

## Reading it honestly

- The three new events start with the release that carries them, so there is no
  "before" for steps 2 to 4. Compare the primary metric using only the existing
  events in the table for a before and after.
- `workspace_primary_tapped` with `action = done` drops with this release: "Done"
  became "Go to My Jobs" straight after posting, and is still sent as `done`.
- `$screen` for My Jobs is also sent when the tab is prepared underneath the
  bounty's page. Use `featured_job_viewed`, which waits until it can be seen.
- Volumes are small. Read counts next to every percentage.

## First poster recovery (2026-12-24)

A first poster published, deleted two minutes later, tried again and left. A
template tap had replaced their title. These say when that happens again.

| Event | Fires | Properties |
| --- | --- | --- |
| `post_template_replace_prompt` | A template tapped over a title the poster wrote asks first | `action` (`shown`, `kept`, `replaced`), `template_id` |
| `post_when_chip_tapped` | Now also says what the tap did | `result` (`set`, `changed`, `already_set`, `typing`) |
| `post_when_removed` | "Remove" beside the chosen time | `chip`, `details_length_after` |
| `messages_empty_state_viewed` | The messenger loaded with no conversations. Once per visit | none |
| `bounty_deleted` | Now also says from where, how old, and whether it was their first | `source_screen`, `minutes_since_posted`, `within_60m`, `is_first_bounty` |
| `founder_outreach_completed` | An admin recorded a personal contact | `recovery_id`, `channel`, `hours_since_deleted` |

A first bounty taken down within the hour is `bounty_deleted` with
`is_first_bounty = true` and `within_60m = true`. Leave out
`source_screen = publish_rollback`: that is the app undoing a post whose
payment failed. The last three `bounty_deleted` properties are null when they
could not be read, which is not the same as false.

The record of who to follow up with is the database, not PostHog:
`public.first_poster_recoveries`, shown at the top of the admin Today screen.
Whether the poster came back or posted again is worked out there.

### Names asked for, and what already answers them

| Asked for | Use |
| --- | --- |
| `bounty_composer_opened`, `messages_composer_auto_opened`, `messages_composer_opened` | `composer_opened` (`entry_kind` and `entry_point` say how; the messenger has no way into the composer) |
| `bounty_submission_started` | `bounty_submitted` |
| `bounty_publication_confirmed`, `bounty_publication_state_viewed` | `posted_confirmation_viewed` |
| `post_publish_destination_viewed` | `job_workspace_viewed` with `just_posted = true` |
| `my_bounties_opened` | `featured_job_viewed` (`side = posted`) |
| `bounty_application_received`, `bounty_application_viewed` | `application_submitted`, `application_viewed` |
| `schedule_option_selected`, `schedule_value_selected`, `schedule_value_saved` | `post_when_chip_tapped` (a chip sets and saves in one tap) |
| `schedule_picker_dismissed` | `post_when_removed` (there is no picker to dismiss on step 1) |
| `bounty_repost_started`, `bounty_repost_completed`, `poster_returned_after_recovery` | `first_poster_recoveries.reposted_at`, and `returned` in its admin list |
| `first_bounty_deleted_within_60m` | `bounty_deleted`, filtered as above |
| `first_bounty_recovery_eligible`, `founder_outreach_created` | a row in `first_poster_recoveries` |

`$screen` named `messages` is the My Jobs tab, for history's sake. A poster
seen on `messages` right after posting is looking at their bounty, not an empty
inbox.
