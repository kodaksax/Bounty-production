/**
 * @jest-environment node
 *
 * supabase/functions/_shared/calls-core.ts: the pure parts of Bounty calls
 * (calls + calls-webhook edge functions). Twilio signatures are checked
 * against Node's own HMAC, not against values copied from this module.
 */
import { createHmac, webcrypto } from 'crypto';
import {
  afterDialSpeech,
  callEventFor,
  computeTwilioSignature,
  formToParams,
  isUuid,
  isValidTwilioSignature,
  normalizeUsPhone,
  parseWebhookStep,
  planDialOutcome,
  planInboundStatus,
  planScreenResult,
  refusalSpeech,
  spokenJobTitle,
  spokenName,
  stableEventUuid,
  twimlConnect,
  twimlScreen,
  twimlSayAndHangup,
  webhookUrl,
  xmlEscape,
} from '../../supabase/functions/_shared/calls-core';

const subtle = webcrypto.subtle as any;

function nodeSignature(token: string, url: string, params: Record<string, string>) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha1', token).update(data, 'utf8').digest('base64');
}

describe('normalizeUsPhone', () => {
  it.each([
    ['(202) 555-0101', '+12025550101'],
    ['202.555.0101', '+12025550101'],
    ['1 202 555 0101', '+12025550101'],
    ['+1 202-555-0101', '+12025550101'],
  ])('%s -> %s', (input, out) => expect(normalizeUsPhone(input)).toBe(out));

  it.each(['555-0101', '+44 20 7946 0958', '(102) 555-0101', '(202) 155-0101', '', '22025550101'])(
    'refuses %s',
    (input) => expect(normalizeUsPhone(input)).toBeNull()
  );

  it('refuses non-strings', () => {
    expect(normalizeUsPhone(undefined)).toBeNull();
    expect(normalizeUsPhone(2025550101 as any)).toBeNull();
  });
});

describe('Twilio signatures', () => {
  const token = 'test-auth-token';
  const url = 'https://example.supabase.co/functions/v1/calls-webhook?step=dial_done&sid=abc';
  const params = { CallSid: 'CA123', DialCallStatus: 'no-answer', From: '+12025550101', To: '+12025550199' };

  it('matches an independent HMAC-SHA1 over url + sorted params', async () => {
    expect(await computeTwilioSignature(token, url, params, subtle)).toBe(nodeSignature(token, url, params));
  });

  it('accepts the right signature', async () => {
    await expect(isValidTwilioSignature(token, url, params, nodeSignature(token, url, params), subtle)).resolves.toBe(true);
  });

  it('refuses a changed parameter, URL or token', async () => {
    const sig = nodeSignature(token, url, params);
    await expect(isValidTwilioSignature(token, url, { ...params, DialCallStatus: 'completed' }, sig, subtle)).resolves.toBe(false);
    await expect(isValidTwilioSignature(token, `${url}x`, params, sig, subtle)).resolves.toBe(false);
    await expect(isValidTwilioSignature('other-token', url, params, sig, subtle)).resolves.toBe(false);
  });

  it('fails closed when anything is missing', async () => {
    const sig = nodeSignature(token, url, params);
    await expect(isValidTwilioSignature(undefined, url, params, sig, subtle)).resolves.toBe(false);
    await expect(isValidTwilioSignature(token, '', params, sig, subtle)).resolves.toBe(false);
    await expect(isValidTwilioSignature(token, url, params, null, subtle)).resolves.toBe(false);
  });

  it('reads a form body into the params Twilio signed', () => {
    expect(formToParams('CallSid=CA1&From=%2B12025550101&Digits=1')).toEqual({ CallSid: 'CA1', From: '+12025550101', Digits: '1' });
  });
});

describe('what callers hear', () => {
  it('says names and titles safely', () => {
    expect(spokenName('maria_g', 'They')).toBe('Maria g');
    expect(spokenName('Lee Smith', 'They')).toBe('Lee');
    expect(spokenName('  ', 'They')).toBe('They');
    expect(spokenName('12345', 'Someone')).toBe('Someone');
    expect(spokenJobTitle('  Mow   lawn ')).toBe('Mow lawn');
    expect(spokenJobTitle('')).toBeNull();
    expect(spokenJobTitle('x'.repeat(80))).toHaveLength(60);
  });

  it('escapes XML in everything it speaks or links', () => {
    expect(xmlEscape(`a&b<c>"d"'e'`)).toBe('a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;');
    const xml = twimlConnect({
      recipientName: 'Maria',
      jobTitle: 'Fix <door> & lock',
      recipientPhone: '+12025550102',
      bountyNumber: '+12025550199',
      screenUrl: webhookUrl('https://h/functions/v1/calls-webhook', 'screen', 'S1'),
      dialDoneUrl: webhookUrl('https://h/functions/v1/calls-webhook', 'dial_done', 'S1'),
    });
    expect(xml).toContain('Fix &lt;door&gt; &amp; lock');
    expect(xml).toContain('step=screen&amp;sid=S1');
    expect(xml).not.toMatch(/<door>/);
  });

  it('rings the recipient from the Bounty number, for 25 s, capped at an hour', () => {
    const xml = twimlConnect({
      recipientName: 'Maria', jobTitle: null, recipientPhone: '+12025550102', bountyNumber: '+12025550199',
      screenUrl: 's', dialDoneUrl: 'd',
    });
    expect(xml).toContain('callerId="+12025550199"');
    expect(xml).toContain('timeout="25"');
    expect(xml).toContain('timeLimit="3600"');
    expect(xml).toContain('<Number url="s" method="POST">+12025550102</Number>');
    expect(xml).toContain('Connecting you to Maria. Please hold.');
    expect(xml).not.toContain('<Record');
  });

  it('screens the recipient: only a key press continues, silence hangs up', () => {
    const xml = twimlScreen({ callerName: 'Lee', jobTitle: 'Mow lawn', resultUrl: 'r' });
    expect(xml).toContain('<Gather numDigits="1"');
    expect(xml).toContain('This is a Bounty call from Lee about Mow lawn. Press 1 to talk.');
    expect(xml.indexOf('<Hangup/>')).toBeGreaterThan(xml.indexOf('</Gather>'));
  });

  it('never reads out a phone number when refusing', () => {
    for (const r of ['unknown_number', 'no_pending_call', 'busy', 'quiet_hours', 'rate_limited', 'recipient_no_phone', 'ended', 'whatever', null]) {
      expect(refusalSpeech(r, 'Maria')).not.toMatch(/\d{3}/);
    }
    expect(twimlSayAndHangup(refusalSpeech('busy', 'Maria'))).toContain('Maria is on another call.');
  });

  it('tells the caller how the ring ended', () => {
    expect(afterDialSpeech('completed', 'Maria')).toBeNull();
    expect(afterDialSpeech('missed', 'Maria')).toMatch(/^Maria didn't answer/);
    expect(afterDialSpeech('declined', 'Maria')).toMatch(/^Maria can't talk right now/);
    expect(afterDialSpeech('failed', 'Maria')).toMatch(/didn't go through/);
  });
});

describe('Twilio outcomes -> call statuses', () => {
  it.each([
    ['completed', 'completed', 'hung_up'],
    ['busy', 'declined', 'busy'],
    ['no-answer', 'missed', 'no_answer'],
    ['canceled', 'canceled', 'caller_hung_up'],
    ['failed', 'failed', 'provider_error'],
    [undefined, 'failed', 'provider_error'],
  ])('dial %s -> %s (%s)', (dial, status, reason) => {
    expect(planDialOutcome(dial as any)).toEqual({ status, endedReason: reason });
  });

  it('the caller leg ending before an answer is a cancel; non-final statuses are ignored', () => {
    expect(planInboundStatus('completed')).toEqual({ status: 'canceled', endedReason: 'caller_hung_up' });
    expect(planInboundStatus('in-progress')).toBeNull();
    expect(planInboundStatus('ringing')).toBeNull();
  });

  it('only 1 connects; another key declines; silence decides nothing', () => {
    expect(planScreenResult('1')).toEqual({ connect: true, end: null });
    expect(planScreenResult('2')).toEqual({ connect: false, end: { status: 'declined', endedReason: 'pressed_other' } });
    expect(planScreenResult('')).toEqual({ connect: false, end: null });
    expect(planScreenResult(undefined)).toEqual({ connect: false, end: null });
  });

  it('routes only known steps and builds signed URLs', () => {
    expect(parseWebhookStep('voice')).toBe('voice');
    expect(parseWebhookStep('drop table')).toBeNull();
    expect(webhookUrl('https://h/fn/', 'dial_done', 'a b')).toBe('https://h/fn?step=dial_done&sid=a%20b');
    expect(webhookUrl('https://h/fn', 'status')).toBe('https://h/fn?step=status');
    expect(isUuid('6f1c1c1e-1234-4abc-8def-0123456789ab')).toBe(true);
    expect(isUuid("1' OR '1'='1")).toBe(false);
  });
});

describe('analytics', () => {
  const base = {
    changed: true, session_id: 'S', bounty_id: 'B', caller_id: 'U', recipient_id: 'V', caller_role: 'poster', entry_point: 'thread_header',
  };

  it.each([
    ['dialing', 'call_initiated'],
    ['ringing', 'call_ringing'],
    ['connected', 'call_answered'],
    ['completed', 'call_ended'],
    ['canceled', 'call_ended'],
    ['missed', 'call_missed'],
    ['declined', 'call_declined'],
    ['failed', 'call_failed'],
  ])('%s -> %s', (status, event) => {
    expect(callEventFor({ ...base, status })?.event).toBe(event);
  });

  it('sends nothing for a non-change', () => {
    expect(callEventFor({ ...base, status: 'completed', changed: false })).toBeNull();
    expect(callEventFor({ ...base, status: 'bogus' })).toBeNull();
  });

  it('carries roles, entry point and duration; ids and enums only', () => {
    const e = callEventFor({ ...base, status: 'completed', duration_seconds: 125, ended_reason: 'hung_up' })!;
    expect(e.distinctId).toBe('U');
    expect(e.properties).toEqual({
      bounty_id: 'B', call_session_id: 'S', caller_role: 'poster', recipient_role: 'hunter',
      call_entry_point: 'thread_header', call_status: 'completed', call_ended_reason: 'hung_up', call_duration: 125,
    });
    const props = JSON.stringify(callEventFor({ ...base, status: 'missed' })!.properties);
    expect(props).not.toMatch(/\+1\d{10}|phone|name/i);
  });

  it('gives each fact one stable uuid', async () => {
    const a = await stableEventUuid('S:call_ended', subtle);
    expect(a).toBe(await stableEventUuid('S:call_ended', subtle));
    expect(a).not.toBe(await stableEventUuid('S:call_missed', subtle));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
