/**
 * jobStage (lib/utils/job-stage.ts): the one place a job's stage is decided.
 * The rules that used to differ per surface, and the stages added so every
 * surface has the same words for them (refactor/single-job-stage).
 */
import { jobStage } from '../../../lib/utils/job-stage';
import { JARGON } from '../../helpers/jargon';

const NOW = new Date('2026-11-21T12:00:00Z');

function lifecycle(status: string, over: Record<string, unknown> = {}) {
  return { status, headline: 'Headline', explanation: 'Explanation.', nextStep: 'Next.', tone: 'progress', waitingOn: 'other', ...over } as any;
}

const HIRED = { status: 'in_progress', amount: 60, is_for_honor: false, accepted_by: 'h1', created_at: '2026-11-16T08:00:00Z', funding_mode: 'at_accept' };

function poster(over: Record<string, unknown> = {}) {
  return jobStage('poster', {
    bounty: HIRED,
    lifecycle: lifecycle('in_progress'),
    helperName: 'Ana R.',
    applicantCount: 0,
    submission: null,
    hasDispute: false,
    openJobCharge: null,
    now: NOW,
    ...over,
  } as any);
}

function hunter(over: Record<string, unknown> = {}) {
  return jobStage('hunter', {
    bounty: HIRED,
    lifecycle: lifecycle('in_progress'),
    posterName: 'Lee K.',
    requestStatus: 'accepted',
    submission: null,
    hasDispute: false,
    now: NOW,
    ...over,
  } as any);
}

describe('the answer', () => {
  it('carries the step, the key, the headline, the next step and the money line from one view', () => {
    const s = poster({ hired: { phase: 'working', hiredAt: null, silentSince: null } });
    expect(s).toEqual(
      expect.objectContaining({
        step: 3,
        stageKey: 'working',
        headline: 'Ana is working on your job.',
        nextAction: expect.objectContaining({ key: 'message' }),
        moneyLine: { kind: 'held', text: 'Your $60 is with Bounty. Nobody is paid until you approve.' },
      })
    );
    expect(s.view.now).toBe(s.headline);
  });
});

describe('a phase that is not known yet (a failed read, or still loading)', () => {
  it('poster: "Ana is your helper", never "working"', () => {
    const s = poster({ hired: null, hiredAt: '2026-11-20T16:12:00Z' });
    expect(s.stageKey).toBe('hired');
    expect(s.headline).toBe('Ana is your helper.');
    // The hire time still says when, while the phase is unknown.
    expect(s.view.means).toMatch(/^You chose Ana yesterday at /);
  });

  it('helper: "Lee chose you", never "working"', () => {
    const s = hunter({ hired: null });
    expect(s.stageKey).toBe('hired');
    expect(s.headline).toBe('Lee chose you for this job.');
  });

  it('a change requested is its own stage either way', () => {
    expect(poster({ hired: null, submission: { status: 'revision_requested' } }).stageKey).toBe('change_requested');
    expect(hunter({ hired: null, submission: { status: 'revision_requested' } }).stageKey).toBe('change_requested');
  });

  it('without a name, the poster is not told "Your helper is your helper"', () => {
    expect(poster({ helperName: null, hired: null }).headline).toBe('You chose a helper.');
  });
});

describe('a request to cancel', () => {
  it('the poster asked: "You asked to cancel", on step 3, the money still held', () => {
    const s = poster({ cancellation: { requesterType: 'poster' }, lifecycle: lifecycle('cancellation_requested') });
    expect(s.stageKey).toBe('cancel_requested');
    expect(s.step).toBe(3);
    expect(s.headline).toBe('You asked to cancel.');
    expect(s.view.means).toBe('Ana will answer your request. Until then the job carries on as it is.');
    expect(s.moneyLine?.kind).toBe('held');
  });

  it('who asked is not known: no one is named', () => {
    const s = poster({ cancellation: null, lifecycle: lifecycle('cancellation_requested') });
    expect(s.stageKey).toBe('cancel_requested');
    expect(s.headline).toBe('A request to cancel is open.');
  });

  it('the helper asked: their page says so, and waits on the poster', () => {
    const s = hunter({ cancellation: { requesterType: 'hunter' }, lifecycle: lifecycle('cancellation_requested') });
    expect(s.stageKey).toBe('cancel_requested');
    expect(s.headline).toBe('You asked to cancel.');
    expect(s.nextAction?.key).toBe('message');
  });

  it('the poster asked: the helper answers it', () => {
    const s = hunter({ cancellation: { requesterType: 'poster' }, lifecycle: lifecycle('cancellation_requested') });
    expect(s.headline).toBe('Lee asked to cancel.');
    expect(s.nextAction).toEqual(expect.objectContaining({ key: 'respond_cancellation', label: 'Answer the request', kind: 'primary' }));
  });

  it("an offer that wasn't chosen never shows another person's request", () => {
    const s = hunter({
      requestStatus: 'pending',
      bounty: { ...HIRED, accepted_by: 'someone-else' },
      cancellation: { requesterType: 'hunter' },
      lifecycle: lifecycle('cancellation_requested'),
    });
    expect(s.stageKey).not.toBe('cancel_requested');
  });
});

describe("an offer that didn't go ahead", () => {
  const open = { ...HIRED, status: 'open', accepted_by: null };
  it('the poster said no: not "chose someone else"', () => {
    const s = hunter({ bounty: open, requestStatus: 'rejected', requestRejectionSource: 'poster', lifecycle: lifecycle('rejected') });
    expect(s.stageKey).toBe('not_chosen');
    expect(s.headline).toBe("Lee didn't go ahead with your offer.");
  });

  it('no answer in time: closed by itself, in plain words', () => {
    const s = hunter({ bounty: open, requestStatus: 'rejected', requestRejectionSource: 'system_expiry', lifecycle: lifecycle('rejected', { headline: 'Application closed' }) });
    expect(s.headline).toBe('Your offer closed.');
    expect(s.view.means).toBe("Lee didn't answer in time, so it closed by itself.");
  });

  it('someone was chosen: says so', () => {
    const s = hunter({ requestStatus: 'rejected', requestRejectionSource: 'system_bounty_closed', bounty: { ...HIRED, accepted_by: 'h2' }, lifecycle: lifecycle('rejected') });
    expect(s.headline).toBe('Lee chose someone else.');
  });
});

describe('the money line on an open job nobody has read the charge for (My Jobs, the chat)', () => {
  const open = { status: 'open', amount: 60, is_for_honor: false, accepted_by: null, created_at: '2026-11-21T08:00:00Z' };
  it('an unknown funding mode claims neither paid nor unpaid', () => {
    expect(poster({ bounty: { ...open, funding_mode: null }, lifecycle: lifecycle('open') }).moneyLine).toBeNull();
  });
  it('pay when you choose, and paid at posting, say what they are', () => {
    expect(poster({ bounty: { ...open, funding_mode: 'at_accept' }, lifecycle: lifecycle('open') }).moneyLine?.kind).toBe('none');
    expect(poster({ bounty: { ...open, funding_mode: 'at_post' }, lifecycle: lifecycle('open') }).moneyLine?.kind).toBe('held');
  });
});

it('jargon: every stage added here reads in plain words', () => {
  const views = [
    poster({ cancellation: { requesterType: 'poster' }, lifecycle: lifecycle('cancellation_requested') }),
    poster({ cancellation: null, lifecycle: lifecycle('cancellation_requested') }),
    poster({ helperName: null, hired: null }),
    hunter({ cancellation: { requesterType: 'hunter' }, lifecycle: lifecycle('cancellation_requested') }),
    hunter({ cancellation: { requesterType: 'poster' }, lifecycle: lifecycle('cancellation_requested') }),
    hunter({ cancellation: null, lifecycle: lifecycle('cancellation_requested') }),
    hunter({ bounty: { ...HIRED, status: 'open', accepted_by: null }, requestStatus: 'rejected', requestRejectionSource: 'poster', lifecycle: lifecycle('rejected') }),
    hunter({ bounty: { ...HIRED, status: 'open', accepted_by: null }, requestStatus: 'rejected', requestRejectionSource: 'system_expiry', lifecycle: lifecycle('rejected') }),
    hunter({ bounty: { ...HIRED, status: 'open', accepted_by: null }, requestStatus: 'rejected', requestRejectionSource: 'system_bounty_closed', lifecycle: lifecycle('rejected') }),
  ];
  for (const s of views) {
    const words = [s.view.stage, s.view.now, s.view.means, s.view.after, s.moneyLine?.text, s.nextAction?.label].filter(Boolean).join(' ');
    expect(words).not.toMatch(JARGON);
  }
});
