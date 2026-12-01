/**
 * lib/calls/call-copy.ts: the words every call surface uses.
 */
import {
  HIDDEN_CALL_REASONS,
  describeCallCard,
  describeCallRefusal,
  describeCallStatus,
  describePhoneVerifyError,
  formatCallClock,
  formatCallDuration,
  formatUsPhone,
  isLiveCallStatus,
} from '../../../lib/calls/call-copy';

describe('describeCallRefusal', () => {
  it('asks for the caller\'s own number, and says theirs stays private', () => {
    const c = describeCallRefusal('caller_no_phone', 'Maria');
    expect(c.action).toBe('add_phone');
    expect(c.text).toContain("Maria won't see your number");
  });

  it.each([
    ['caller_calls_off', 'turn_on_calls'],
    ['recipient_no_phone', 'message'],
    ['quiet_hours', 'message'],
    ['dispute_open', 'message'],
    ['unavailable', 'message'],
    ['busy', 'message'],
    ['too_soon', 'message'],
    ['rate_limited', 'message'],
    ['calls_paused', 'message'],
    ['they_are_calling_you', null],
    ['you_are_on_a_call', null],
    ['account_inactive', null],
    ['network', 'retry'],
    [undefined, 'retry'],
  ])('%s -> %s', (reason, action) => {
    expect(describeCallRefusal(reason as any, 'Maria').action).toBe(action);
  });

  it('never reveals a block: unavailable reads like any other "not now"', () => {
    const c = describeCallRefusal('unavailable', 'Maria');
    expect(`${c.title} ${c.text}`).not.toMatch(/block/i);
  });

  it('hides the button for reasons nobody can act on, and only those', () => {
    expect([...HIDDEN_CALL_REASONS].sort()).toEqual(['job_closed', 'not_hired', 'not_participants', 'not_signed_in']);
    expect(HIDDEN_CALL_REASONS.has('caller_no_phone')).toBe(false);
    expect(HIDDEN_CALL_REASONS.has('quiet_hours')).toBe(false);
  });
});

describe('describeCallStatus', () => {
  it('says connected only for connected', () => {
    for (const s of ['dialing', 'ringing', 'missed', 'declined', 'canceled', 'failed', 'completed'] as const) {
      expect(describeCallStatus(s, 'Maria').title).not.toMatch(/on the phone/i);
    }
    expect(describeCallStatus('connected', 'Maria').title).toBe('On the phone with Maria');
  });

  it('walks the caller through the two steps', () => {
    expect(describeCallStatus('dialing', 'Maria').text).toContain("They'll see Bounty's number, not yours.");
    expect(describeCallStatus('ringing', 'Maria').title).toBe('Ringing Maria');
  });

  it('explains how it ended', () => {
    expect(describeCallStatus('completed', 'Maria', { durationSeconds: 245 }).text).toBe('You talked for 4 min.');
    expect(describeCallStatus('missed', 'Maria').title).toBe("Maria didn't answer");
    expect(describeCallStatus('declined', 'Maria').title).toBe("Maria can't talk right now");
    expect(describeCallStatus('failed', 'Maria', { endedReason: 'not_dialed' }).title).toBe("The call didn't start");
    expect(describeCallStatus('failed', 'Maria', { endedReason: 'permission_revoked' }).title).toBe("This call can't go through");
  });

  it('knows which statuses are live', () => {
    expect(['dialing', 'ringing', 'connected'].every(isLiveCallStatus)).toBe(true);
    expect(['completed', 'missed', 'declined', 'canceled', 'failed', null].some(isLiveCallStatus as any)).toBe(false);
  });
});

describe('describeCallCard', () => {
  const me = 'me';
  it('shows finished calls from the viewer\'s side', () => {
    expect(describeCallCard({ status: 'completed', callerId: me, ringingAt: 'x', durationSeconds: 125 }, me, 'Maria'))
      .toEqual({ text: 'You called Maria · 2 min', missed: false });
    expect(describeCallCard({ status: 'completed', callerId: 'her', ringingAt: 'x', durationSeconds: 30 }, me, 'Maria'))
      .toEqual({ text: 'Maria called you · 30 sec', missed: false });
    expect(describeCallCard({ status: 'missed', callerId: 'her', ringingAt: 'x', durationSeconds: null }, me, 'Maria'))
      .toEqual({ text: 'Missed call from Maria', missed: true });
    expect(describeCallCard({ status: 'canceled', callerId: 'her', ringingAt: 'x', durationSeconds: null }, me, 'Maria'))
      .toEqual({ text: 'Missed call from Maria', missed: true });
    expect(describeCallCard({ status: 'declined', callerId: me, ringingAt: 'x', durationSeconds: null }, me, 'Maria'))
      .toEqual({ text: 'You called Maria · No answer', missed: false });
  });

  it('leaves out calls that never rang and calls still going', () => {
    expect(describeCallCard({ status: 'canceled', callerId: me, ringingAt: null, durationSeconds: null }, me, 'Maria')).toBeNull();
    expect(describeCallCard({ status: 'failed', callerId: me, ringingAt: null, durationSeconds: null }, me, 'Maria')).toBeNull();
    expect(describeCallCard({ status: 'ringing', callerId: me, ringingAt: 'x', durationSeconds: null }, me, 'Maria')).toBeNull();
  });
});

describe('formatting', () => {
  it.each([
    [0, '0 sec'],
    [45, '45 sec'],
    [60, '1 min'],
    [245, '4 min'],
    [3600, '1 hr'],
    [3900, '1 hr 5 min'],
    [null, '0 sec'],
  ])('duration %s -> %s', (s, out) => expect(formatCallDuration(s as any)).toBe(out));

  it('formats the running clock', () => {
    expect(formatCallClock(133)).toBe('02:13');
    expect(formatCallClock(3733)).toBe('1:02:13');
  });

  it('formats the Bounty number for reading', () => {
    expect(formatUsPhone('+12025550199')).toBe('(202) 555-0199');
    expect(formatUsPhone('oops')).toBe('oops');
  });

  it('turns every verification reason into a sentence', () => {
    for (const r of ['invalid_phone', 'too_many_attempts', 'code_expired', 'wrong_code', 'blocked', 'no_callable_job', 'calls_paused', 'x']) {
      expect(describePhoneVerifyError(r)).toMatch(/\.$/);
    }
  });
});
