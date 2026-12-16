/**
 * How process-notification treats a chat message (#1192). The worker is a
 * Deno.serve entrypoint, so this reads the source; the rules themselves are
 * tested in message-email.test.ts.
 */
import fs from 'fs';
import path from 'path';

const read = (file: string) => fs.readFileSync(path.join(__dirname, '../..', file), 'utf8').replace(/\r/g, '');
const worker = read('supabase/functions/process-notification/index.ts');

const before = (first: string, second: string) => {
  expect(worker.indexOf(first)).toBeGreaterThan(-1);
  expect(worker.indexOf(second)).toBeGreaterThan(worker.indexOf(first));
};

it('a message never takes the email that goes out beside every other push', () => {
  expect(worker).toContain("const messageEmail = notificationType === 'message'");
  expect(worker).toContain('if (!emailFallback && !messageEmail && !emailDispatched && emailRecipients.length > 0) {');
});

it('only someone the push did not reach gets one, and the push result is known first', () => {
  before('for (const [userId, outcome] of pushOutcome.entries())', "if (outcome?.status === 'sent') continue");
});

it('a row that is not due is left alone before it can be claimed', () => {
  before('if (isNotDueYet(', "rpc('fn_claim_notification_outbox'");
});

it('the words are read again once the row is claimed, so a message that joined it is said', () => {
  before("rpc('fn_claim_notification_outbox'", "select('title, body, data, count')");
});

it('nothing is written or sent about a chat that has already been read', () => {
  before("message: 'Already read'", "from('notifications').insert(notificationRows)");
});

it('a push that turns out not to have arrived queues the same one email', () => {
  const receipts = worker.slice(worker.indexOf('async function checkPushReceipts'), worker.indexOf('/** Sends (or drops, or puts back) one waiting message email.'));
  expect(receipts).toContain('queueMessageEmail(admin');
  expect(worker).toContain('if ((emailFallback || messageEmail) && typeof ticketId');
});
