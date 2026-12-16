/**
 * The poster's receipt for a finished, paid job (#1241).
 *
 * Every amount and date is the server's own record (get_job_story, the rows
 * "The story so far" shows), never worked out here. When the record is missing
 * a piece, or doesn't match the job, there is no receipt: a wrong one is worse
 * than none, and the wallet still lists the payment.
 */
import { firstName } from '../my-jobs/format';
import type { JobStoryRow } from '../services/job-story-service';

export interface JobReceipt {
  jobId: string;
  title: string;
  helperName: string | null;
  paid: number;
  /** Null when the server only estimated the day. */
  paidAt: string | null;
  releasedAt: string | null;
  /** Money that came back to the poster, e.g. after a decision on a report. */
  returned: number | null;
}

const cents = (n: number | null | undefined) => Math.round(Number(n ?? 0) * 100);
const dollars = (n: number) => `$${n.toFixed(2)}`;
const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

export function jobReceipt({
  bounty,
  rows,
  helperName,
}: {
  bounty: { id: string | number; title?: string | null; amount?: number | null; is_for_honor?: boolean | null };
  rows: JobStoryRow[];
  helperName: string | null | undefined;
}): JobReceipt | null {
  if (bounty.is_for_honor) return null;
  const find = (kind: JobStoryRow['kind']) => rows.find((row) => row.kind === kind) ?? null;
  const paidIn = find('paid_in') ?? find('card_held');
  const released = find('paid');
  if (!paidIn?.amount || !released || cents(paidIn.amount) !== cents(bounty.amount)) return null;
  const refund = find('refunded');
  const when = (row: JobStoryRow) => (row.isEstimate ? null : row.at);
  return {
    jobId: String(bounty.id),
    title: bounty.title?.trim() || 'Job',
    helperName: helperName?.trim() || null,
    paid: paidIn.amount,
    paidAt: when(paidIn),
    releasedAt: when(released),
    returned: refund?.amount ? refund.amount : null,
  };
}

/** "You paid $60 on December 12": the line above the button. */
export function receiptLine(receipt: JobReceipt): string {
  const amount = cents(receipt.paid) % 100 === 0 ? `$${Math.round(receipt.paid)}` : dollars(receipt.paid);
  return receipt.paidAt ? `You paid ${amount} on ${day(receipt.paidAt).replace(/, \d{4}$/, '')}` : `You paid ${amount}`;
}

/** The whole receipt as plain text, to send or file. */
export function receiptText(receipt: JobReceipt): string {
  const to = firstName(receipt.helperName) ?? 'your helper';
  return [
    'Bounty receipt',
    '',
    `Job: ${receipt.title}`,
    receipt.helperName ? `Done by: ${receipt.helperName}` : null,
    '',
    receipt.paidAt ? `Paid: ${dollars(receipt.paid)} on ${day(receipt.paidAt)}` : `Paid: ${dollars(receipt.paid)}`,
    receipt.releasedAt ? `Released to ${to}: ${day(receipt.releasedAt)}` : `Released to ${to}`,
    receipt.returned ? `Returned to you: ${dollars(receipt.returned)}` : null,
    receipt.returned ? `Total: ${dollars(receipt.paid - receipt.returned)}` : `Total: ${dollars(receipt.paid)}`,
    '',
    `Job number: ${receipt.jobId}`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}
