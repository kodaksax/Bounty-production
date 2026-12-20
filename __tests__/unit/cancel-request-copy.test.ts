/**
 * The words of "I can't do this job any more" (#1202), and the internal tag
 * that used to reach the other person with the reason.
 */
import { cancelReasons, cancelReasonToSend, cancelRequestCopy } from '../../lib/utils/cancel-request-copy';
import { buildBountyThreadEvents } from '../../lib/utils/bounty-thread-events';
import { cancellationReasonText } from '../../lib/utils/shared-job-copy';

const pick = (key: string) => cancelReasons('Lee').find((r) => r.key === key)!;

describe('the reasons', () => {
  it("are the helper's, not the poster's", () => {
    const labels = cancelReasons('Lee').map((r) => r.label);
    expect(labels).toContain("I can't reach Lee");
    expect(labels.join(' ')).not.toMatch(/posted by mistake|changed my mind|no longer needed/i);
  });

  it('a reason on its own is enough, and reads as a sentence', () => {
    expect(cancelReasonToSend(pick('something_came_up'), '  ')).toBe("Something came up and I can't do it.");
    expect(cancelReasonToSend(pick('something_came_up'), ' My car broke down. ')).toBe(
      "Something came up and I can't do it. My car broke down."
    );
  });

  it('"Something else" has to be said, and nothing is sent before a choice', () => {
    expect(cancelReasonToSend(pick('other'), '  ')).toBeNull();
    expect(cancelReasonToSend(pick('other'), 'I moved away')).toBe('I moved away');
    expect(cancelReasonToSend(null, 'I moved away')).toBeNull();
  });

  it('"I don\'t feel safe" never tells the poster so', () => {
    expect(cancelReasonToSend(pick('safety_concern'), '')).toBe("I can't finish this bounty.");
  });
});

describe('what it says will happen', () => {
  it('paid: the poster has to agree, and where the money goes', () => {
    const copy = cancelRequestCopy({ poster: 'Lee', amount: '$45', isForHonor: false });
    expect(copy.whatHappens).toMatch(/^Lee has to agree\./);
    expect(copy.whatHappens).toContain('the full $45 goes back to them');
    expect(copy.send).toBe('Ask Lee to cancel');
  });

  it('for honor: it ends now, and no money is mentioned as moving', () => {
    const copy = cancelRequestCopy({ poster: 'the poster', amount: '$0', isForHonor: true });
    expect(copy.whatHappens).toContain('ends the bounty right away. The poster is told');
    expect(copy.whatHappens).not.toContain('$');
    expect(copy.send).toBe('End the bounty');
  });
});

describe('cancellationReasonText', () => {
  it.each([
    ['[category:changed_mind] My car broke down', 'My car broke down'],
    ['[category:something_came_up] [sic] as typed', '[sic] as typed'],
    ['No tag here', 'No tag here'],
    ['[category:other] ', null],
    ['  ', null],
    [null, null],
    [undefined, null],
  ])('%p reads as %p', (stored, shown) => {
    expect(cancellationReasonText(stored)).toBe(shown);
  });

  it('is what the job chat shows the other person', () => {
    const events = buildBountyThreadEvents({
      role: 'poster',
      viewerId: 'poster-1',
      bounty: { id: 'b1', status: 'cancellation_requested', amount: 45, poster_id: 'poster-1', accepted_by: 'helper-1', created_at: '2026-12-01T10:00:00Z' },
      request: { id: 'r1', status: 'accepted', hunter_id: 'helper-1', created_at: '2026-12-01T11:00:00Z' },
      cancellation: { id: 'c1', status: 'pending', requester_type: 'hunter', reason: '[category:changed_mind] My car broke down', created_at: '2026-12-02T10:00:00Z' },
    } as any);
    const card = events.find((e) => e.kind === 'cancellation_requested')!;
    expect(card.note).toBe('My car broke down');
  });
});
