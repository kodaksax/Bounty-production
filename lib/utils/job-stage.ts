/**
 * The one answer to "where is this job?", for both sides and every surface:
 * the job page (poster /postings/[bountyId], helper /in-progress/[bountyId]/hunter/*),
 * My Jobs (cards and "Your offers"), and the job chat's status row
 * (/tabs/bounty-thread/[bountyId]). Each surface loads its records, resolves
 * the lifecycle, and calls jobStage; none of them decides a stage itself, so
 * two surfaces can't describe the same job in different words
 * (refactor/single-job-stage, Whole-Job Test 2026-11-24).
 *
 * Pure: no React, no fetching. Inputs come fully loaded; a surface shows
 * its loader until they are (E2E-01).
 *
 * The words are the two side mappers' (poster-stage-copy.ts,
 * hunter-stage-copy.ts), which hold the copy for every stage. Call this,
 * not them: the rules that used to differ per caller live here.
 *
 * __tests__/contract/job-stage-surfaces.test.ts checks every fixture state,
 * both sides, on every surface, for the same stageKey and step.
 */
import { describeHunterStage, type HunterActionKey, type HunterStageInput, type HunterStageView } from './hunter-stage-copy';
import { describePosterStage, type PosterActionKey, type PosterStageInput, type PosterStageView } from './poster-stage-copy';
import type { JobStep } from './job-steps';
import type { StageAction, StageKey, StageMoney } from './stage-copy-types';

export type JobStageRole = 'poster' | 'hunter';

export interface JobStage<K extends string, V> {
  /** Position on the five-step bar. */
  step: JobStep;
  /** The moment, named the same on every surface. */
  stageKey: StageKey;
  /** What's happening, in one sentence ("3 people want to help."). */
  headline: string;
  /** The one next step, or null when nothing is asked of the viewer. */
  nextAction: StageAction<K> | null;
  /** The money truth, or null when there is nothing to say (honor, unknown). */
  moneyLine: StageMoney | null;
  /** Everything the job page draws for this stage. */
  view: V;
}

export type PosterJobStage = JobStage<PosterActionKey, PosterStageView>;
export type HunterJobStage = JobStage<HunterActionKey, HunterStageView>;

/**
 * Hired, nothing sent yet, and the hired / working / silent reads aren't in
 * (or failed): the poster is told who their helper is, never that they are
 * "working" (E2E-05). The job page and the chat each applied this
 * themselves; My Jobs didn't, so its card said "working" where the page said
 * "Ana is your helper".
 */
function withKnownOrHiredPhase(input: PosterStageInput): PosterStageInput {
  if (input.hired) return input;
  const hiredWorking = !!input.bounty.accepted_by && input.bounty.status === 'in_progress';
  if (!hiredWorking || input.submission?.status === 'revision_requested') return input;
  return { ...input, hired: { phase: 'hired', hiredAt: input.hiredAt ?? null, silentSince: null, othersClosed: [] } };
}

/**
 * The same rule on the helper's side: chosen, working toward a submission,
 * and the phase unknown (a failed message read, or a conversation list
 * without the person-message columns): "Jordan chose you" is true whatever
 * the phase is. My Jobs used to guess from the conversation's last message.
 */
function withKnownOrHiredHunterPhase(input: HunterStageInput): HunterStageInput {
  if (input.hired) return input;
  const chosen = input.requestStatus === 'accepted' || input.requestStatus == null;
  if (!chosen || input.bounty.status !== 'in_progress' || !input.bounty.accepted_by) return input;
  if (input.submission?.status === 'revision_requested') return input;
  return { ...input, hired: { phase: 'hired', silentSince: null } };
}

function pick<K extends string, V extends { step: JobStep; stageKey: StageKey; now: string; primary: StageAction<K> | null; money: StageMoney | null }>(
  view: V
): JobStage<K, V> {
  return {
    step: view.step,
    stageKey: view.stageKey,
    headline: view.now,
    nextAction: view.primary,
    moneyLine: view.money,
    view,
  };
}

export function jobStage(viewerRole: 'poster', inputs: PosterStageInput): PosterJobStage;
export function jobStage(viewerRole: 'hunter', inputs: HunterStageInput & { now?: Date }): HunterJobStage;
export function jobStage(
  viewerRole: JobStageRole,
  inputs: PosterStageInput | (HunterStageInput & { now?: Date })
): PosterJobStage | HunterJobStage {
  if (viewerRole === 'poster') {
    return pick<PosterActionKey, PosterStageView>(describePosterStage(withKnownOrHiredPhase(inputs as PosterStageInput)));
  }
  const hunter = inputs as HunterStageInput & { now?: Date };
  return pick<HunterActionKey, HunterStageView>(describeHunterStage(withKnownOrHiredHunterPhase(hunter), hunter.now ?? new Date()));
}
