/**
 * Lifecycle matrix tests.
 *
 * The point of lib/utils/bounty-lifecycle.ts is that the poster and the hunter
 * see two consistent halves of one story, so most of these assertions are about
 * agreement between the two roles for the same underlying backend state —
 * exactly the class of bug (each screen composing its own sentence) the module
 * exists to prevent.
 */
import {
  BOUNTY_ATTENTION_GROUP_LABELS,
  getBountyAttentionGroup,
  getBountyDetailSurface,
  getOwnerJobSurface,
  getBountyStages,
  getWaitingOnLabel,
  resolveBountyLifecycle,
} from '../../../lib/utils/bounty-lifecycle';

const FUTURE = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
const PAST = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

const bounty = (over: Record<string, unknown> = {}) => ({
  id: 'b1',
  status: 'open',
  amount: 50,
  end_date: FUTURE,
  ...over,
});

describe('resolveBountyLifecycle — poster lifecycle', () => {
  it('an open bounty with no applications waits on hunters and needs nothing', () => {
    const s = resolveBountyLifecycle({ bounty: bounty(), role: 'poster', applicationCount: 0 });
    expect(s.status).toBe('open');
    expect(s.waitingOn).toBe('other');
    expect(s.needsAttention).toBe(false);
    expect(s.group).toBe('waiting');
    expect(s.stageIndex).toBe(0);
  });

  it('an open bounty with applications flips to needs-attention with a review CTA', () => {
    const s = resolveBountyLifecycle({ bounty: bounty(), role: 'poster', applicationCount: 3 });
    expect(s.headline).toBe('3 hunters applied');
    expect(s.needsAttention).toBe(true);
    expect(s.waitingOn).toBe('you');
    expect(s.primaryAction?.key).toBe('review_applications');
    expect(s.group).toBe('attention');
  });

  it('singularizes a single application', () => {
    const s = resolveBountyLifecycle({ bounty: bounty(), role: 'poster', applicationCount: 1 });
    expect(s.headline).toBe('1 hunter applied');
  });

  it('in-progress work waits on the hunter and offers messaging, not approval', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress', accepted_by: 'u2' }),
      role: 'poster',
      otherPartyName: 'Dana',
    });
    expect(s.waitingOn).toBe('other');
    expect(s.needsAttention).toBe(false);
    expect(s.primaryAction?.key).toBe('message');
    expect(s.explanation).toContain('Dana');
    expect(s.stageIndex).toBe(1);
  });

  it('a pending submission becomes the poster’s single most urgent action', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress', accepted_by: 'u2' }),
      role: 'poster',
      submissionStatus: 'pending',
    });
    expect(s.status).toBe('review_needed');
    expect(s.headline).toBe('Awaiting your approval');
    expect(s.needsAttention).toBe(true);
    expect(s.primaryAction?.key).toBe('review_submission');
    expect(s.stageIndex).toBe(2);
  });

  it('a revision the poster requested hands the ball back to the hunter', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress', accepted_by: 'u2' }),
      role: 'poster',
      submissionStatus: 'revision_requested',
    });
    expect(s.headline).toBe('Changes requested');
    expect(s.waitingOn).toBe('other');
    expect(s.needsAttention).toBe(false);
  });

  it('completed but unsettled escrow reads as processing, not as paid', () => {
    const held = resolveBountyLifecycle({
      bounty: bounty({ status: 'completed' }),
      role: 'poster',
      paymentState: 'held',
    });
    expect(held.headline).toBe('Payment processing');
    expect(held.tone).toBe('progress');

    const released = resolveBountyLifecycle({
      bounty: bounty({ status: 'completed' }),
      role: 'poster',
      paymentState: 'released',
    });
    expect(released.headline).toBe('Completed — payment released');
    expect(released.primaryAction?.key).toBe('leave_review');
    expect(released.group).toBe('past');
  });

  it('an archived completed job is completed for its selected hunter receipt', () => {
    const state = resolveBountyLifecycle({
      bounty: bounty({ status: 'archived', completed_at: PAST, accepted_by: 'hunter-a' }),
      role: 'hunter',
      viewerId: 'hunter-a',
      paymentState: 'released',
    });
    expect(state.status).toBe('completed');
    expect(state.headline).toBe('Paid');
    expect(state.primaryAction?.key).toBe('view_payout');
  });

  it('an unclaimed bounty past its deadline asks for a new time, not a second posting (#1354)', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ end_date: PAST }),
      role: 'poster',
    });
    expect(s.status).toBe('deadline_passed');
    expect(s.needsAttention).toBe(true);
    expect(s.primaryAction).toMatchObject({ key: 'edit', label: 'Change the time' });
    expect(s.explanation).not.toContain('hunter hasn');
  });

  it('an unclaimed bounty past its deadline still points at the offers it has (#1350)', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ end_date: PAST }),
      role: 'poster',
      applicationCount: 2,
    });
    expect(s.status).toBe('deadline_passed');
    expect(s.primaryAction?.key).toBe('review_applications');
    expect(s.explanation).toContain('2 hunters');
  });

  it('a claimed bounty past its deadline points at the hunter instead', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress', end_date: PAST, accepted_by: 'u2' }),
      role: 'poster',
    });
    expect(s.status).toBe('deadline_passed');
    expect(s.primaryAction?.key).toBe('message');
    // The poster's route out of an accepted bounty is a dispute, not a
    // cancellation request: requests are the HUNTER's exit, and granting one
    // returns the poster's escrow in full. Offering it to the poster made them
    // both requester and beneficiary of a consent flow.
    const keys = s.secondaryActions.map(a => a.key);
    expect(keys).toContain('open_dispute');
    expect(keys).not.toContain('cancel_bounty');
  });

  it('cancelled, archived and deleted postings are terminal and offer a repost', () => {
    for (const status of ['cancelled', 'archived', 'deleted']) {
      const s = resolveBountyLifecycle({ bounty: bounty({ status }), role: 'poster' });
      expect(s.needsAttention).toBe(false);
      expect(s.group).toBe('past');
      expect(s.primaryAction?.key).toBe('repost');
    }
  });

  // #1196: the absent-poster sweep archives a bounty whose offers went
  // unanswered. The poster must be told why, not shown a bare "Archived".
  it('a bounty the sweep closed for unanswered offers says so to its poster', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'archived', stale_reason: 'poster_absent' }),
      role: 'poster',
    });
    expect(s.headline).toBe('Closed: offers went unanswered');
    expect(s.explanation).toMatch(/offers went unanswered/);
    expect(s.group).toBe('past');
    expect(s.needsAttention).toBe(false);
    expect(s.primaryAction).toEqual(expect.objectContaining({ key: 'repost', label: 'Post it again' }));
  });

  it('a bounty the poster archived themselves keeps the plain archived copy', () => {
    const s = resolveBountyLifecycle({ bounty: bounty({ status: 'archived' }), role: 'poster' });
    expect(s.headline).toBe('Archived');
    expect(s.explanation).toBe('This posting is archived and no longer visible to hunters.');
  });
});

describe('resolveBountyLifecycle — hunter lifecycle', () => {
  it('a pending application waits on the poster', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty(),
      role: 'hunter',
      requestStatus: 'pending',
      otherPartyName: 'Sam',
    });
    expect(s.status).toBe('applied');
    expect(s.headline).toBe('Application sent');
    expect(s.waitingOn).toBe('other');
    expect(s.secondaryActions.map(a => a.key)).toContain('withdraw_application');
  });

  it('a rejected application is terminal, routes onward, and can be cleared from the list', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty(),
      role: 'hunter',
      requestStatus: 'rejected',
    });
    expect(s.status).toBe('rejected');
    expect(s.primaryAction?.key).toBe('find_bounties');
    expect(s.group).toBe('past');
    // Previously secondaryActions was empty here, so a hunter who landed on the
    // detail screen (rather than the postings list, which had its own ad-hoc
    // discard handler) had no way to manage a rejected application at all.
    expect(s.secondaryActions.map(a => a.key)).toContain('discard_application');
  });

  // Every request the expiry job closed rendered "Not selected — went with
  // another hunter", contradicting the "this wasn't a rejection" notification.
  it.each(['system_expiry', 'system_poster_absent', 'system_bounty_closed'])(
    'a %s closure is not described as the poster choosing someone else',
    (source) => {
      const s = resolveBountyLifecycle({
        bounty: bounty(),
        role: 'hunter',
        requestStatus: 'rejected',
        requestRejectionSource: source,
      });
      expect(s.status).toBe('rejected');
      expect(s.headline).toBe('Application closed');
      expect(s.explanation).not.toMatch(/another hunter/);
      expect(s.primaryAction?.key).toBe('find_bounties');
      expect(s.secondaryActions.map(a => a.key)).toContain('discard_application');
    }
  );

  // system_expiry also fires 168h after the poster engaged (e.g. messaged),
  // so the copy may only claim no decision was made, never no response.
  it('a system_expiry closure says no decision was made, not that the poster never responded', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty(),
      role: 'hunter',
      requestStatus: 'rejected',
      requestRejectionSource: 'system_expiry',
    });
    expect(s.explanation).toMatch(/didn't make a decision in time/);
    expect(s.explanation).not.toMatch(/respond/);
  });

  it('a poster-sourced rejection keeps the "Not selected" copy', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty(),
      role: 'hunter',
      requestStatus: 'rejected',
      requestRejectionSource: 'poster',
    });
    expect(s.headline).toBe('Not selected');
  });

  // BNTY-11: getBountyDisplayStatus used to have no case for a deleted bounty,
  // so this fell through to its unknown-status default of 'open' — a hunter
  // whose application was still pending when the poster deleted the bounty
  // saw "Application sent" on a bounty that no longer exists.
  it('a pending application on a deleted bounty reads as no longer available, not open', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'deleted' }),
      role: 'hunter',
      requestStatus: 'pending',
    });
    expect(s.status).toBe('deleted');
    expect(s.headline).toBe('No longer available');
    expect(s.needsAttention).toBe(false);
    expect(s.primaryAction?.key).toBe('find_bounties');
    expect(s.group).toBe('past');
  });

  it('accepted work is the hunter’s action item', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress', accepted_by: 'me' }),
      role: 'hunter',
      requestStatus: 'accepted',
    });
    expect(s.needsAttention).toBe(true);
    expect(s.waitingOn).toBe('you');
    expect(s.primaryAction?.key).toBe('submit_work');
    expect(s.group).toBe('attention');
  });

  it('the hunter on the clock is the one offered a cancellation request', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress', accepted_by: 'me' }),
      role: 'hunter',
      requestStatus: 'accepted',
    });
    const cancel = s.secondaryActions.find(a => a.key === 'cancel_bounty');
    expect(cancel).toBeDefined();
    // Labelled as a request, not an outright cancel — it needs the poster's
    // (or support's) approval, and approving it refunds the poster in full.
    expect(cancel?.label).toBe('Request cancellation');
  });

  it('only the hunter’s own submission reads as submitted for review', () => {
    const mine = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress' }),
      role: 'hunter',
      requestStatus: 'accepted',
      submissionStatus: 'pending',
      submissionIsMine: true,
    });
    expect(mine.status).toBe('submitted_for_review');
    expect(mine.waitingOn).toBe('other');

    const someoneElses = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress' }),
      role: 'hunter',
      requestStatus: 'accepted',
      submissionStatus: 'pending',
      submissionIsMine: false,
    });
    expect(someoneElses.status).toBe('in_progress');
  });

  it('a still-pending application on a claimed bounty means someone else won it', () => {
    // The poster accepted another hunter; this row was never explicitly
    // rejected. Telling this hunter they are "on the clock" would be a lie.
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress', accepted_by: 'someone-else' }),
      role: 'hunter',
      requestStatus: 'pending',
      otherPartyName: 'Sam',
    });
    expect(s.headline).toBe('Another hunter was selected');
    expect(s.needsAttention).toBe(false);
    expect(s.primaryAction?.key).toBe('find_bounties');
    expect(s.group).toBe('past');
  });

  it('an `accepted` row loses to accepted_by when the viewer is someone else (#876)', () => {
    // Legacy bounties carry two `accepted` rows; only accepted_by is the hunter.
    const loser = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress', accepted_by: 'hunter-a' }),
      role: 'hunter',
      viewerId: 'hunter-b',
      requestStatus: 'accepted',
    });
    expect(loser.headline).toBe('Another hunter was selected');
    expect(loser.needsAttention).toBe(false);
    expect(loser.group).toBe('past');

    const winner = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress', accepted_by: 'hunter-a' }),
      role: 'hunter',
      viewerId: 'hunter-a',
      requestStatus: 'accepted',
    });
    expect(winner.headline).not.toBe('Another hunter was selected');
    expect(winner.status).toBe('in_progress');
  });

  it('the hunter named in accepted_by is the hired hunter even before their request status loads', () => {
    // accepted_by is the server's record of who was hired. Screens that have
    // not loaded the request yet (null) or seed it as 'pending' used to tell
    // the hired hunter "Another hunter was selected · Nothing is owed".
    for (const requestStatus of [null, undefined, 'pending'] as const) {
      const s = resolveBountyLifecycle({
        bounty: bounty({ status: 'in_progress', accepted_by: 'hunter-a' }),
        role: 'hunter',
        viewerId: 'hunter-a',
        requestStatus,
      });
      expect(s.headline).not.toBe('Another hunter was selected');
      expect(s.status).toBe('in_progress');
    }

    const completed = resolveBountyLifecycle({
      bounty: bounty({ status: 'completed', accepted_by: 'hunter-a' }),
      role: 'hunter',
      viewerId: 'hunter-a',
      requestStatus: null,
    });
    expect(completed.status).not.toBe('rejected');
  });

  it('never reports a payout to a hunter who was not the selected one', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'completed', accepted_by: 'someone-else' }),
      role: 'hunter',
      requestStatus: 'pending',
    });
    expect(s.headline).toBe('Another hunter was selected');
    expect(s.explanation).not.toContain('added to your balance');
  });

  it('a requested revision is urgent for the hunter and asks for a resubmit', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress' }),
      role: 'hunter',
      requestStatus: 'accepted',
      submissionStatus: 'revision_requested',
    });
    expect(s.headline).toBe('Changes requested');
    expect(s.needsAttention).toBe(true);
    expect(s.primaryAction?.label).toBe('Resubmit work');
  });

  it('payment state separates "approved" from "paid"', () => {
    const held = resolveBountyLifecycle({
      bounty: bounty({ status: 'completed' }),
      role: 'hunter',
      requestStatus: 'accepted',
      paymentState: 'held',
    });
    expect(held.headline).toBe('Approved — payment on the way');

    const paid = resolveBountyLifecycle({
      bounty: bounty({ status: 'completed' }),
      role: 'hunter',
      requestStatus: 'accepted',
      paymentState: 'released',
    });
    expect(paid.headline).toBe('Paid');
    expect(paid.tone).toBe('positive');
  });
});

describe('resolveBountyLifecycle — overlays outrank the normal flow', () => {
  it('a dispute freezes both sides and points at support', () => {
    for (const role of ['poster', 'hunter'] as const) {
      const s = resolveBountyLifecycle({
        bounty: bounty({ status: 'in_progress' }),
        role,
        submissionStatus: 'pending',
        submissionIsMine: true,
        hasDispute: true,
      });
      expect(s.headline).toBe('Dispute under review');
      expect(s.waitingOn).toBe('support');
      expect(s.needsAttention).toBe(true);
      expect(s.primaryAction?.key).toBe('view_dispute');
    }
  });

  it('a pending cancellation outranks in-progress work, and is only "on you" for whoever must respond', () => {
    // The poster requested the cancellation, so the hunter must respond — the
    // poster is waiting on the hunter, not the other way around.
    const requester = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress' }),
      role: 'poster',
      hasCancellationRequest: true,
      cancellationRequestedByRole: 'poster',
    });
    expect(requester.status).toBe('cancellation_requested');
    expect(requester.waitingOn).toBe('other');
    expect(requester.needsAttention).toBe(false);
    expect(requester.primaryAction?.key).not.toBe('respond_cancellation');

    const responder = resolveBountyLifecycle({
      bounty: bounty({ status: 'cancellation_requested' }),
      role: 'hunter',
      requestStatus: 'accepted',
      hasCancellationRequest: true,
      cancellationRequestedByRole: 'poster',
    });
    expect(responder.status).toBe('cancellation_requested');
    expect(responder.waitingOn).toBe('you');
    expect(responder.needsAttention).toBe(true);
    expect(responder.primaryAction?.key).toBe('respond_cancellation');
  });

  it('a pending cancellation with no known requester tells neither side it is on them', () => {
    for (const role of ['poster', 'hunter'] as const) {
      const s = resolveBountyLifecycle({
        bounty: bounty({ status: 'cancellation_requested' }),
        role,
        hasCancellationRequest: true,
      });
      expect(s.status).toBe('cancellation_requested');
      expect(s.waitingOn).toBe('support');
      expect(s.needsAttention).toBe(false);
      expect(s.primaryAction?.key).not.toBe('respond_cancellation');
    }
  });
});

describe('poster and hunter never both think it is the other’s turn', () => {
  const scenarios = [
    { name: 'open with applications', bounty: bounty(), poster: { applicationCount: 2 }, hunter: { requestStatus: 'pending' } },
    {
      name: 'work in progress',
      bounty: bounty({ status: 'in_progress', accepted_by: 'me' }),
      poster: {},
      hunter: { requestStatus: 'accepted' },
    },
    {
      name: 'submitted for review',
      bounty: bounty({ status: 'in_progress', accepted_by: 'me' }),
      poster: { submissionStatus: 'pending' },
      hunter: { requestStatus: 'accepted', submissionStatus: 'pending', submissionIsMine: true },
    },
  ];

  it.each(scenarios)('$name has exactly one side holding the ball', ({ bounty: b, poster, hunter }) => {
    const p = resolveBountyLifecycle({ bounty: b, role: 'poster', ...poster });
    const h = resolveBountyLifecycle({ bounty: b, role: 'hunter', ...hunter });
    const blocked = [p.waitingOn === 'you', h.waitingOn === 'you'].filter(Boolean).length;
    expect(blocked).toBe(1);
    // …and the other side is explicitly told they are waiting.
    expect(p.waitingOn === 'you' ? h.waitingOn : p.waitingOn).toBe('other');
  });
});

describe('visitors', () => {
  it('sees an open bounty as applyable', () => {
    const s = resolveBountyLifecycle({ bounty: bounty(), role: 'visitor' });
    expect(s.primaryAction?.key).toBe('apply');
  });

  it('is told plainly when a bounty is already claimed', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress' }),
      role: 'visitor',
    });
    expect(s.headline).toBe('Already claimed');
    expect(s.primaryAction?.key).toBe('find_bounties');
  });
});

describe('presentation helpers', () => {
  it('labels stages differently for each role so "review" is unambiguous', () => {
    expect(getBountyStages('poster').map(s => s.label)).toEqual([
      'Posted',
      'In progress',
      'Your review',
      'Paid',
    ]);
    expect(getBountyStages('hunter')[2].label).toBe('In review');
    // Stage ids stay stable across roles — screens key off the id, not the label.
    expect(getBountyStages('poster').map(s => s.id)).toEqual(getBountyStages('hunter').map(s => s.id));
  });

  it('names the party being waited on', () => {
    expect(getWaitingOnLabel('you', 'poster')).toBe('Waiting on you');
    expect(getWaitingOnLabel('other', 'poster', 'Dana')).toBe('Waiting on Dana');
    expect(getWaitingOnLabel('other', 'hunter', null)).toBe('Waiting on the poster');
    expect(getWaitingOnLabel('nobody', 'poster')).toBeNull();
  });

  it('groups on the resolved state, not on the raw status', () => {
    expect(getBountyAttentionGroup({ needsAttention: true, waitingOn: 'other', status: 'completed' })).toBe('attention');
    expect(getBountyAttentionGroup({ needsAttention: false, waitingOn: 'other', status: 'open' })).toBe('waiting');
    expect(getBountyAttentionGroup({ needsAttention: false, waitingOn: 'you', status: 'in_progress' })).toBe('active');
    expect(Object.keys(BOUNTY_ATTENTION_GROUP_LABELS)).toHaveLength(4);
  });
});

describe('getBountyDetailSurface — deep links never land on a wall', () => {
  it('sends the poster to their own dashboard', () => {
    expect(getBountyDetailSurface({ isPoster: true })).toBe('poster');
  });

  it('sends anyone with an application to the hunter hub, rejected included', () => {
    for (const requestStatus of ['pending', 'accepted', 'rejected']) {
      expect(getBountyDetailSurface({ isPoster: false, requestStatus })).toBe('hunter');
    }
  });

  it('keeps an accepted hunter off the public view even when the request lookup failed', () => {
    expect(
      getBountyDetailSurface({ isPoster: false, requestStatus: null, isAcceptedHunter: true })
    ).toBe('hunter');
  });

  it('sends a stranger to the read-only public view, not the poster dashboard', () => {
    // The regression this guards: a shared link used to open the poster's
    // dashboard, which alerted "Access Denied" and called router.back() — with
    // nothing behind it when the link came from outside the app.
    expect(getBountyDetailSurface({ isPoster: false, requestStatus: null })).toBe('public');
    expect(getBountyDetailSurface({ isPoster: false })).toBe('public');
  });
});

describe('money and party name formatting', () => {
  it('renders whole dollars without cents and honors for-honor bounties', () => {
    const paid = resolveBountyLifecycle({ bounty: bounty({ amount: 50 }), role: 'poster', applicationCount: 1 });
    expect(paid.nextStep).toContain('$50');

    const cents = resolveBountyLifecycle({ bounty: bounty({ amount: 12.5 }), role: 'poster', applicationCount: 1 });
    expect(cents.nextStep).toContain('$12.50');

    const honor = resolveBountyLifecycle({
      bounty: bounty({ is_for_honor: true, amount: 0 }),
      role: 'poster',
      applicationCount: 1,
    });
    expect(honor.nextStep).toContain('for honor');
  });

  it('falls back to a role word when the other party has no name yet', () => {
    const s = resolveBountyLifecycle({
      bounty: bounty({ status: 'in_progress' }),
      role: 'poster',
      otherPartyName: '   ',
    });
    expect(s.explanation).toContain('the hunter');
  });
});

// Whole-Job Test rerun (2026-11-29): a direct /bounty/<id>/public link showed
// the poster and the hired helper the old public page.
describe('getOwnerJobSurface', () => {
  const job = { posterId: 'poster-1', userId: 'poster-1', acceptedBy: 'helper-1' };
  it('sends the poster and the hired helper to their own job page', () => {
    expect(getOwnerJobSurface({ ...job, viewerId: 'poster-1' })).toBe('poster');
    expect(getOwnerJobSurface({ ...job, posterId: null, viewerId: 'poster-1' })).toBe('poster');
    expect(getOwnerJobSurface({ ...job, viewerId: 'helper-1' })).toBe('hunter');
  });

  it('decides the poster as the job page does: poster_id, else user_id', () => {
    // A row whose columns disagree: only poster_id counts, as in
    // useBountyLifecycle. Otherwise /postings would send the user_id viewer
    // straight back here (a redirect loop).
    const split = { posterId: 'poster-1', userId: 'someone-else', acceptedBy: 'helper-1' };
    expect(getOwnerJobSurface({ ...split, viewerId: 'poster-1' })).toBe('poster');
    expect(getOwnerJobSurface({ ...split, viewerId: 'someone-else' })).toBeNull();
  });

  it('keeps the public page for everyone else, applicants and signed-out visitors included', () => {
    expect(getOwnerJobSurface({ ...job, viewerId: 'someone-else' })).toBeNull();
    expect(getOwnerJobSurface({ ...job, viewerId: null })).toBeNull();
    expect(getOwnerJobSurface({ ...job, acceptedBy: null, viewerId: 'applicant-1' })).toBeNull();
  });
});
