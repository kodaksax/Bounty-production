/**
 * The two call notification types, end to end in the repo: the database
 * allows them, process-notification and the app agree on their category,
 * they're never emailed, and a tap opens the job chat with that person.
 */
import * as fs from 'fs';
import * as path from 'path';
import { categoryForNotificationType } from '../../../lib/config/notification-taxonomy';
import { resolveNotificationDeepLink, supportsActionSheet } from '../../../lib/services/notification-deep-links';
import { isEmailSuppressedType } from '../../../supabase/functions/process-notification/email-fallback';

const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../..', p), 'utf8');

describe.each(['call_missed', 'call_incoming'])('%s', (type) => {
  it('is in the database type list', () => {
    expect(read('supabase/migrations/20261201120000_poster_hunter_calls.sql')).toContain(`'${type}'`);
  });

  it('is a messages notification on both sides', () => {
    expect(categoryForNotificationType(type)).toBe('messages');
    expect(read('supabase/functions/process-notification/index.ts')).toMatch(new RegExp(`${type}: 'messages'`));
  });

  it('is never emailed', () => {
    expect(isEmailSuppressedType(type)).toBe(true);
  });

  it('has no action sheet; a tap opens the chat', () => {
    expect(supportsActionSheet({ type })).toBe(false);
  });
});

describe('where a call notification goes', () => {
  it('poster: the chat with that helper', () => {
    expect(resolveNotificationDeepLink({ type: 'call_missed', data: { bountyId: 'b1', role: 'poster', otherUserId: 'h1' } as any }))
      .toEqual({ kind: 'route', path: '/tabs/bounty-thread/b1?role=poster&with=h1' });
  });

  it('helper: the job chat', () => {
    expect(resolveNotificationDeepLink({ type: 'call_incoming', data: { bountyId: 'b1', role: 'hunter', otherUserId: 'p1' } as any }))
      .toEqual({ kind: 'route', path: '/tabs/bounty-thread/b1?role=hunter' });
  });

  it('without a job, nothing to open', () => {
    expect(resolveNotificationDeepLink({ type: 'call_missed', data: {} as any })).toEqual({ kind: 'none' });
  });
});
