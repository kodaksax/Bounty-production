# Call usage

When and how a poster and the hunter they hired call each other. Code:
`lib/calls/call-analytics.ts` and `lib/services/call-service.ts`. Everything is
behind the PostHog flag `poster-hunter-calls`: no flag, no button, no events.

Calls go phone to phone. **Bounty can't know whether a call was answered or how
long it lasted.** `call_dialer_opened` is the closest thing to "a call was
made". The person can still cancel in their phone app, so it's an upper bound.

No event carries a phone number, a name or a code.

## Events

| Event | When | Properties |
| --- | --- | --- |
| `call_button_shown` | The button is on screen. Once per job and place per app run | job, `call_entry_point`, `call_availability` |
| `call_button_tapped` | Every tap | job, `call_entry_point`, `call_availability` |
| `call_number_revealed` | The server handed over the number | `bounty_id`, `caller_role`, `call_entry_point` |
| `call_start_refused` | The server said no | `bounty_id`, `call_refused_reason`, `call_entry_point` |
| `call_dialer_opened` | The phone's dialer opened. Not sent for a redial | job, `call_entry_point` |
| `call_dialer_unavailable` | This device can't place calls | job, `call_entry_point` |
| `call_sheet_action` | A button in the call sheet | job, `call_action`, `call_refused_reason` |
| `call_phone_verification` | Each step of verifying a number | `verification_source`, `verification_step`, `verification_error` |
| `calls_setting_changed` | Calls turned on or off | `calls_enabled`, `setting_source` |

"job" is `bounty_id`, `caller_role` (`poster` / `hunter`), `job_status`,
`hours_since_hire` (null when the screen doesn't know the hire time) and
`local_hour` (0-23, on the caller's own clock).

- `call_entry_point`: `thread_header`, `job_page`, or `call_sheet` for a retry from the sheet.
- `call_availability`: `ready`, or the reason a tap would be refused.
- `call_action`: `message`, `report`, `verify_phone`, `turn_on_calls`, `retry`, `redial`.

`call_number_revealed` and `call_start_refused` existed before; the rest are new.

## Questions

Leave out `is_internal` people, as everywhere else.

- **Is it used?** Funnel by `bounty_id`: `call_button_shown` → `call_button_tapped` → `call_dialer_opened`.
- **Who calls whom?** `call_dialer_opened` by `caller_role`.
- **When?** `call_dialer_opened` by `hours_since_hire`, and by `local_hour`.
- **From where?** `call_dialer_opened` by `call_entry_point`.
- **What stops people?** `call_start_refused` by `call_refused_reason`. `recipient_no_phone` covers both no
  verified number and calls turned off; the server doesn't say which.
- **Does verifying a number lose people?** `call_phone_verification` by `verification_step`.

For exact counts of numbers shared, use the `call_number_reveals` table (service
role only). It doesn't depend on analytics reaching PostHog.
