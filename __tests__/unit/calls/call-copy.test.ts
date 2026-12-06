/**
 * lib/calls/call-copy.ts: the words every call surface uses. Calls go phone
 * to phone, so no wording may promise a number stays private.
 */
import * as fs from 'fs';
import * as path from 'path';
import { HIDDEN_CALL_REASONS, describeCallRefusal, formatUsPhone, numberSharingLine } from '../../../lib/calls/call-copy';

describe('describeCallRefusal', () => {
  it('asks the caller to verify their number, and says both numbers are shared', () => {
    const c = describeCallRefusal('caller_no_phone', 'Maria');
    expect(c.action).toBe('add_phone');
    expect(c.text).toBe("Calls use your own phone. Maria will see your number, and you'll see theirs.");
  });

  it.each([
    ['caller_calls_off', 'turn_on_calls'],
    ['recipient_no_phone', 'message'],
    ['quiet_hours', 'message'],
    ['dispute_open', 'message'],
    ['unavailable', 'message'],
    ['not_funded', 'message'],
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

  it('hides the button for reasons nobody can act on, including an unfunded job', () => {
    expect([...HIDDEN_CALL_REASONS].sort()).toEqual(['job_closed', 'not_funded', 'not_hired', 'not_participants', 'not_signed_in']);
    expect(HIDDEN_CALL_REASONS.has('caller_no_phone')).toBe(false);
    expect(HIDDEN_CALL_REASONS.has('quiet_hours')).toBe(false);
  });

  it('falls back to a neutral name', () => {
    expect(numberSharingLine(null)).toContain('The other person will see your number');
  });
});

describe('formatUsPhone', () => {
  it.each([
    ['+12025550199', '(202) 555-0199'],
    ['2025550199', '(202) 555-0199'],
    ['+447700900123', '+447700900123'],
    [null, ''],
  ])('%s -> %s', (input, out) => {
    expect(formatUsPhone(input as any)).toBe(out);
  });
});

describe('no call surface promises a private number', () => {
  const files = [
    'lib/calls/call-copy.ts',
    'components/calls/call-button.tsx',
    'components/calls/call-sheet.tsx',
    'components/calls/add-phone-form.tsx',
    'components/calls/call-settings-section.tsx',
  ];
  it.each(files)('%s', (file) => {
    const src = fs.readFileSync(path.join(__dirname, '../../..', file), 'utf8');
    expect(src).not.toMatch(/stays private|won't see your number|never sees? (your|the other)|Bounty phone number/i);
  });
});
