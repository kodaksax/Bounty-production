/**
 * Thread per job: every place that opens a conversation FOR A JOB goes
 * through the job-keyed open (supabaseMessaging.getOrCreateJobThread /
 * messageService.getOrCreateJobConversation → rpc_create_conversation →
 * fn_bounty_thread_id), never the pair-keyed getOrCreateConversation, whose
 * RPC (rpc_get_or_create_dm_conversation) returns any conversation the two
 * share — how Ray's "fixed the tap" landed in the dry-cleaning job's thread.
 *
 * A source contract, because two of these paths can't be reached in a render
 * test: the work screen's fallback only runs when its message box is shown
 * without a conversation (the box needs one), and MyPostingExpandable has no
 * render harness. The paths that can be reached have behaviour tests:
 * use-ask-applicant, use-accept-request-job-thread, completion-service
 * (requestRevision) and bounty-thread-job-thread.
 */
import { readFileSync } from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '../../..');
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8');

// Strip comments so a mention in a doc comment doesn't count as a call.
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const CALLERS: { file: string; jobKeyedCalls: number }[] = [
  { file: 'hooks/useAskApplicant.ts', jobKeyedCalls: 1 },
  { file: 'hooks/useAcceptRequest.ts', jobKeyedCalls: 2 },
  { file: 'lib/services/completion-service.ts', jobKeyedCalls: 1 },
  { file: 'components/my-posting-expandable.tsx', jobKeyedCalls: 2 },
  { file: 'app/tabs/bounty-thread/[bountyId].tsx', jobKeyedCalls: 1 },
  { file: 'app/in-progress/[bountyId]/hunter/work-in-progress.tsx', jobKeyedCalls: 1 },
];

describe.each(CALLERS)('$file', ({ file, jobKeyedCalls }) => {
  const src = code(read(file));

  it('never opens a job’s conversation with the pair-keyed getOrCreateConversation', () => {
    expect(src).not.toMatch(/\bgetOrCreateConversation\s*\(/);
  });

  it('opens it with the job-keyed open', () => {
    const calls = src.match(/\b(getOrCreateJobThread|getOrCreateJobConversation)\s*\(/g) ?? [];
    expect(calls).toHaveLength(jobKeyedCalls);
  });
});
