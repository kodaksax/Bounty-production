/**
 * Notification fan-out failures are recorded, not only logged (MSG-08/09).
 * process-notification is a Deno.serve entrypoint, so like the other worker
 * contract tests this one reads the source.
 */
import fs from 'fs';
import path from 'path';

const worker = fs.readFileSync(
  path.join(__dirname, '../../supabase/functions/process-notification/index.ts'),
  'utf8'
);

describe('process-notification fan-out visibility', () => {
  it('records a failed bell insert on the row and in PostHog', () => {
    const insertBlock = worker.slice(
      worker.indexOf("from('notifications').insert(notificationRows)"),
      worker.indexOf('inAppInserted = true')
    );
    expect(insertBlock).toContain("channel: 'in_app'");
    expect(insertBlock).toContain("reason: 'insert_failed'");
    expect(insertBlock).toContain("event: 'notification_failed'");
  });

  it('retries the bell insert on a later pass only when that pass recorded it failed', () => {
    expect(worker).toMatch(
      /rows\.status === 'pending' \|\| priorInAppInsertFailed/
    );
    expect(worker).toMatch(/entry\?\.channel === 'in_app' && entry\?\.reason === 'insert_failed'/);
  });

  it('reads the email function response instead of treating any 200 as delivered', () => {
    expect(worker).toContain('const emailResp = await fetch(`${supabaseUrl}/functions/v1/send-notification-email`');
    expect(worker).toContain('await emailResp.json()');
    for (const reason of ['email_request_failed', 'email_send_failed', 'email_not_configured']) {
      expect(worker).toContain(`'${reason}'`);
    }
  });

  it('declares deliveryErrors before the first channel that records into it', () => {
    const declared = worker.indexOf('const deliveryErrors: Array<Record<string, unknown>> = []');
    const firstUse = worker.indexOf('deliveryErrors.push(');
    expect(declared).toBeGreaterThan(-1);
    expect(declared).toBeLessThan(firstUse);
  });
});
