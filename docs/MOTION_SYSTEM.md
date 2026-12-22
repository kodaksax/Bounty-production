# Motion System

How Bounty moves. Tokens live in `lib/motion.ts`; this page is the why and the
how-to. Modal presentation has its own deeper write-up in
[MODAL_ANIMATION_STANDARD.md](./MODAL_ANIMATION_STANDARD.md), and it uses these
tokens.

## Principles

- **Responsive before decorative.** Press feedback starts on touch-down and is
  done in ~120ms. Nothing makes the user wait for an animation to finish.
- **Continuity, not choreography.** Motion explains where something came from
  or went. If removing an animation loses no information, it shouldn't exist.
- **Exits are faster than entrances.** Arrivals decelerate (`easeOut`),
  departures accelerate (`easeIn`), in-place changes use `easeInOut`.
- **No overshoot by default.** Springs settle without bounce (`settleSpring`).
- **Reduce Motion is a different animation, not no animation.** Slides become
  crossfades; shimmers become in-place pulses. Feedback that confirms an
  action stays.

## Tokens (`lib/motion.ts`)

| Token | Value | Use |
|---|---|---|
| `duration.press` | 120ms | touch-down feedback |
| `duration.fast` | 160ms | touch-up, chevrons, toggles, small state changes |
| `duration.base` | 220ms | content swaps, dialogs opening, crossfades |
| `duration.screen` | 260ms | route entrances |
| `duration.arrive` | 320ms | a card arriving on a board already on screen |
| `duration.accent` | 1200ms | the green accent on a live change fading away |
| `duration.exit` | 180ms | anything leaving |
| `duration.loaderDelay` | 220ms | wait before a loading indicator may appear |
| `duration.shimmer` | 1400ms | one skeleton sweep, one ring out of the full-screen loader's mark |
| `loadingThreshold.slow` | 8000ms | when a loader starts explaining the wait |
| `press.scale` | 0.97 | buttons and cards that depress |
| `press.opacity` | 0.7 | `activeOpacity` for rows, icons, links |
| `press.scaledOpacity` | 0.9 | `activeOpacity` for surfaces that also scale |
| `distance.route` | 24px | route slide distance |
| `distance.content` | 8px | content settling inside a screen |

`easeOut`, `easeIn` and `easeInOut` are worklet functions. The same function
works as a Reanimated `withTiming` easing and as an RN `Animated.timing`
easing, so both runtimes play identical curves.

## Patterns

**Press feedback.** Use the shared `Button` (components/ui/button.tsx) for
actions. For a pressable card, use `usePressAnimation()` from
`hooks/use-accessible-animation` and set `activeOpacity={press.scaledOpacity}`
on the touchable. For a plain row/icon `TouchableOpacity`, set
`activeOpacity={press.opacity}`. React Native's default is 0.2, which reads as
a blink.

**Route changes.** The root navigator is a native Stack (`app/_layout.tsx`):
pushes slide over the screen below, back reverses it, iOS has the edge swipe,
and the screen underneath stays mounted with its scroll position. Hand-overs
from the auth gate (`index`, `onboarding`, the tab shell) crossfade. Nested
group stacks keep `slide_from_right`. On web the stack doesn't animate, so
`components/ui/route-transition.tsx` adds the entrance there only. Don't add
per-screen entrance animations on top.

**Screens that stay mounted underneath.** A screen that only loads on mount
won't reload when the user comes back to it. Use `useRefreshOnReturn` from
`hooks/useRouteFocus.ts` for data that a pushed screen can change (it skips
the first focus) and keep the refresh silent — no skeletons on return.
Anything painted above every route (the status-bar strip) must come down when
its screen loses focus (`useIsScreenFocused`). A screen that guards leaving
(unsaved changes) must also turn off the swipe: `useSwipeBackEnabled(!dirty)`.

**Modals and sheets.** Use `AppModal` (`variant="dialog" | "sheet"`). Full-height
workflow sheets keep the native `presentationStyle="pageSheet"` slide.

**Loading.** Pick by what is missing, not by how long it takes:

| Waiting for | Use |
|---|---|
| A screen or list whose shape is known | its skeleton (`components/ui/skeleton-loaders.tsx`, Home: `components/bounty-feed-skeleton.tsx`) |
| The next page of a list | the same skeleton, shorter, as the list footer |
| A hand-off or check with no layout yet (launch, permissions, redirects) | `ScreenLoader` |
| One part of a screen with no shape worth previewing | `InlineLoader` |
| A button's own action | `BusyLabel` with a verb: "Sending offer…" |
| Pull to refresh, catch-up, coming back to a screen | the content already there; native `RefreshControl` or nothing |
| An upload | "Uploading… 1 of 3 done". Never a percentage: the storage client reports stages, not bytes |

Timing lives in `hooks/useLoadingFeedback.ts`, shared by all of them:

- 0ms: the control answers the press; a skeleton takes its space.
- `duration.loaderDelay` (220ms): the loader fades up. Anything faster never
  flashes one.
- `loadingThreshold.slow` (8s): it adds "Still loading. Your connection may be
  slow."
- `READ_FETCH_TIMEOUT_MS` (20s, `lib/utils/auth-fetch.ts`): a database read is
  given up on and the screen shows its error state. React Native on Android has
  no timeout of its own, so without this a stalled read never ends.

There is no minimum display time. Content shows the moment it is ready.

Rules:

- **Three answers, three screens.** Loading, empty and failed never look alike.
  "Nothing here" is a claim: make it only after a read that worked. Services
  that swallow errors take `throwOnError`; show `ErrorState` with a retry.
- **Skeletons are for an empty first load only.** If there is something to show,
  keep showing it. `if (loading && items.length === 0)`.
- **Match the real component.** Same padding, radius and line heights
  (`SkeletonLine` takes the text's line height). A wrong-sized skeleton makes
  the screen jump.
- **Keep the way back.** Job screens pass their real top bar to the skeleton.
- **Never a made-up value.** Not `0`, not "Loading..." as someone's name.
- **One action, one spinner.** Track which action is running; a shared flag
  makes "Delete" look like a payment.
- Wrap skeletons in `LoadingRegion`: one spoken label instead of a screen of
  unlabelled boxes, and placeholders can't take taps.

**Live data.** When data changes under someone (Realtime), only the affected
card moves. `components/ui/live-motion.tsx` has the pieces:

- `LiveCard` wraps a card and plays a *cue* once. `new` fades in over 8px with a
  green accent (#18a772) that fades away; `updated` is the accent alone, and the
  card stays put; `settle` is the board's first load; `fields` is for words that
  changed without an edit (the poster took a new name), so no accent. A cue is
  marked played, so list recycling, re-renders and repeated events never replay
  it.
- `LiveText` takes the place of a `Text` whose words can be edited live, and
  fades to the new ones. Inside a `LiveCard` it answers only to that card's cue,
  so a distance that changes because the viewer is walking just updates.
  `ChangeFade` does the same around several elements.
- `FloatingFade` is for things that appear over a list, so nothing shifts.

Rules for a live list: key cards by record, so an update never recreates one.
At the top, show the arrival; scrolled down, hold the position
(`maintainVisibleContentPosition`) and offer a pill. Catch up after a reconnect
or a return to the app quietly: re-read everything that was loaded, keep the
order, no skeleton, no cues. Skeletons are for an empty first load only.

**Live data is never trusted over the database.** `lib/utils/live-bounty.ts`
holds the rules for laying a Realtime record over a loaded bounty. An older
version (`updated_at`) never replaces a newer one; when the order is in doubt,
or Realtime says the record was too big to send whole, the feed reads the row
back. Screens that show one bounty re-read it instead (`useRealtimeRefresh`),
and only the newest read may land.

**When an edit affects sorting or filtering.** Wrong results go at once; a card
that still belongs doesn't move under someone reading it.

| Edited | On a board that filters by it | Order |
| --- | --- | --- |
| Reward, honor | not a filter | "Highest pay" on: moves at once. Otherwise keeps its place until the next refresh |
| Location | leaves the radius at once, joins when it moves in. An address with no map point leaves, as it does in the search | keeps its place |
| Category, online / in person | leaves or joins at once | keeps its place |
| Description, schedule | not a filter. The "Limited details" badge updates at once | keeps its place |
| Deadline passed, status, test flag | leaves at once | n/a |
| Title, photos, requirements, poster name | not a filter | n/a |

"Keeps its place" is `held_order`: pull to refresh, or changing a filter, sorts
it normally. While a detail sheet is open, boards keep every card where it is,
because the sheet belongs to its card (`hooks/useOpenBountyDetail.ts`). Search
results re-run the search, so they follow its sort at once.

**News for the person using the app.** Someone applied to their bounty, or they
were chosen. `components/applications/application-alert-banner.tsx` drops in from
the top over 24px (`duration.arrive`), stays 8s, and leaves in `duration.exit`;
Reduce Motion keeps the fade and drops the slide. It floats: nothing below it
moves, and touches beside it go through. More people applying while it is up
change its words (`ChangeFade`) instead of stacking a second banner. The
bounty's card on Home plays the `updated` accent once and says how many people
want to help. It holds its place for 0.8s after
timing out, so a tap already on its way opens the applicant and not whatever is
underneath. The banner is the only part that leaves by itself; the My jobs
badge and the card's "new" marker stay until that person has been on screen.

**Switches.** Spread `switchColors(theme)` (lib/themes/switch-colors.ts) onto
every React Native `<Switch>`.

## Don'ts

- Don't scale a pressed element *up*, or add bounce to press feedback.
- Don't start a new `Animated.loop` per list item; share a clock.
- Don't animate `width`/`height`/`margin` on the JS thread during gestures.
- Don't wrap the root navigator in a keyed view to animate it. That remounts
  the navigator and resets history.
