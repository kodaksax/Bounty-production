# v3 release reversed

A v3 bounty pays the helper with one Stripe Transfer, drawn from the poster's
captured charge. If that transfer is reversed, fully or partly, the app will
not send another one. Stripe forgets the `v3_release_<bountyId>` idempotency
key after 24 hours, so a second release request would send a new full
transfer. That overpays the helper, or undoes the clawback.

This runbook is for whoever works the admin console's findings.

Code: `supabase/functions/_shared/v3-release-transfer.ts`,
`/bounty-payments/release` (v3 branch), the `transfer.reversed` case in
`supabase/functions/webhooks/index.ts`.

## What the app does

- `transfer.reversed` sets `bounty_v3_funding.state = 'capture_failed'` and
  keeps `stripe_transfer_id`. It also marks the `capture_release` ledger leg
  failed. The bounty's own status is not changed.
- Every later release attempt, from the app, the website or an admin
  release-review approval, gets `409 transfer_reversed`. The message says the
  payment was sent and then reversed, and that the team will review it.
- The first refused attempt writes a **critical** finding,
  `v3_release_reversed_retry_refused`. While it stays unacknowledged, retries
  don't add more. Its `details` hold `bounty_id`, `transfer_id`,
  `amount_cents`, `amount_reversed_cents` (when read from Stripe), and
  `source`.

Nothing refunds the poster and nothing re-pays the helper by itself. At this
point the poster has been charged, and the reversed amount is back on the
platform balance.

## Working the finding

1. **Find out why it was reversed.** Open the transfer in the Stripe
   dashboard and read its reversals. Check `admin_action_log` for a
   `reverse_stripe_transfer` row on this bounty: an admin clawback. If there
   isn't one, the reversal came from the Connect side or the dashboard.
2. **Partial or full?** On a partial reversal the helper kept
   `amount_cents - amount_reversed_cents`. Only the reversed part is in
   question.
3. **Decide who the reversed amount belongs to.** That's the poster or the
   helper, often through the dispute that led to the clawback. Never re-run
   the app's release to settle it.
   - **The helper should have it**, for example after their Connect account
     was replaced: create a transfer in the Stripe dashboard for the reversed
     amount to their current connected account. Use the bounty's charge as
     `source_transaction` and the same `transfer_group`. Use metadata
     `purpose = bounty_release_v3_manual` and `v3_bounty_id = <bounty id>`.
     Leave out these three keys:
     - `purpose = bounty_release_v3`: the release endpoint and webhook treat
       that purpose as the app's own transfer.
     - `bounty_id`: the webhook would route the transfer to the Phase 2
       handler, which finds no `bounty_payments` row and makes Stripe retry
       for days.
     - `user_id`: the webhook could match the transfer by amount onto one of
       the helper's pending withdrawals.
   - **The poster should have it:** refund the reversed amount on the
     bounty's charge from the Stripe dashboard.
4. **Record it.** Add an admin correction note (`correction_note`) on the
   bounty that says what was decided and which Stripe object moved the money.
   Any change to `bounty_v3_funding`, `ledger_entries` or the bounty's status
   is a production data correction: it needs the owner's go, like every
   production change.
5. **Acknowledge the finding** once the money and the note are both done.

## The other finding: `v3_release_transfer_adopted`

A **warning**. A release found a transfer that Stripe already held for this
bounty (an earlier attempt sent it, but the database write after it failed).
It recorded that transfer and sent nothing. Only Stripe's `transfer.created`
event confirms a v3 release, and Stripe stops retrying an event after about
3 days.

If the bounty is still release-pending an hour later, open the transfer's
`transfer.created` event in the Stripe dashboard and resend it to the
production webhook endpoint. Then acknowledge the finding.
