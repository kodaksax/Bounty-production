/**
 * Whole-Job Test E2E-12 / E2E-13 on My Jobs.
 *
 *  - Names: bounties.username is a copy taken when the job was created and
 *    the column defaults to '@user_unknown' (99 of 192 staging jobs). Both
 *    helpers saw "When it's done, tell @user_unknown…". Names now come from
 *    public_profiles; a placeholder is never shown.
 *  - Quotes: the conversation's raw last message can be the server's
 *    "Applied to this bounty." in the helper's name. Only what a person wrote
 *    is quoted.
 */
import { buildMyJobs } from '../../../lib/my-jobs/build-my-jobs';
import { isPlaceholderName, usableName } from '../../../lib/services/public-names';
import { bounty, conversation, makeInput, ME, request } from './fixtures';

const POSTER = 'poster-1';
const HELPER = 'helper-1';
const UNRESOLVED = /@user_|user_unknown|\bUnknown\b|Your hunter/;

function allText(model: ReturnType<typeof buildMyJobs>): string {
  return JSON.stringify(model, (key, value) => (key === 'bounty' || key === 'request' ? undefined : value));
}

describe('names on My Jobs', () => {
  const stored = bounty({ id: 'tap', poster_id: POSTER, username: '@user_unknown', status: 'in_progress', accepted_by: ME });

  it("never shows the stored '@user_unknown' as the poster's name", () => {
    const model = buildMyJobs(makeInput({ hunterRequests: [request({ bounty: stored, status: 'accepted' })] }));
    expect(allText(model)).not.toMatch(UNRESOLVED);
    expect(model.jobs[0].status.text).toBe('You were chosen for this job');
  });

  it("uses the poster's public name, whatever the job row stored", () => {
    const model = buildMyJobs(
      makeInput({
        hunterRequests: [request({ bounty: stored, status: 'accepted' })],
        publicNames: new Map([[POSTER, 'shoal_poster_08']]),
      })
    );
    expect(model.jobs[0].status.text).toBe('shoal_poster_08 chose you for this job');
    expect(allText(model)).not.toMatch(UNRESOLVED);
  });

  it("an offer still waiting names the poster from their profile, never the stored copy", () => {
    const open = bounty({ id: 'open', poster_id: POSTER, username: '@user_unknown' });
    const model = buildMyJobs(
      makeInput({ hunterRequests: [request({ bounty: open })], publicNames: new Map([[POSTER, 'Jordan K.']]) })
    );
    expect(model.offers[0].posterName).toBe('Jordan K.');
    expect(allText(model)).not.toMatch(UNRESOLVED);
  });

  it("the helper on the poster's own job comes from their public name before the conversation's", () => {
    const hired = bounty({ id: 'h', status: 'in_progress', accepted_by: HELPER });
    const model = buildMyJobs(
      makeInput({
        postedBounties: [hired],
        conversations: [conversation({ id: 'c', bountyId: 'h', name: 'Unknown', participantIds: [ME, HELPER] })],
        publicNames: new Map([[HELPER, 'Ana']]),
      })
    );
    expect(allText(model)).toContain('Ana');
    expect(allText(model)).not.toMatch(UNRESOLVED);
  });

  it('placeholders are recognised', () => {
    for (const p of ['@user_unknown', '@user_ab12cd34', 'Unknown', 'user_unknown', '', null, undefined]) {
      expect(isPlaceholderName(p)).toBe(true);
    }
    expect(usableName('user_ab12cd34')).toBe('user_ab12cd34'); // a real (auto-made) handle
    expect(usableName(' Ana ')).toBe('Ana');
  });
});

describe('last message on My Jobs', () => {
  const hired = bounty({ id: 'h', status: 'in_progress', accepted_by: HELPER });
  const unread = (lastMessage: string) =>
    conversation({ id: 'c', bountyId: 'h', name: 'Ana', participantIds: [ME, HELPER], lastMessage, unread: 1 });

  it("never quotes the server's automatic message as the helper's words", () => {
    const model = buildMyJobs(
      makeInput({
        postedBounties: [hired],
        conversations: [unread('Applied to this bounty.')],
        // What a person last wrote: nothing yet.
        lastPersonMessages: new Map([['c', null]]),
      })
    );
    expect(allText(model)).not.toContain('Applied to this bounty');
  });

  it("quotes the last thing a person wrote, not the conversation's raw last message", () => {
    const model = buildMyJobs(
      makeInput({
        postedBounties: [hired],
        conversations: [unread('Submitted the work for review.')],
        lastPersonMessages: new Map([['c', 'Thursday after 4?']]),
      })
    );
    expect(model.jobs[0].detail).toBe('“Thursday after 4?”');
    expect(allText(model)).not.toContain('Submitted the work for review');
  });

  it('with the person-message read missing, says nothing rather than the raw message', () => {
    const model = buildMyJobs(
      makeInput({ postedBounties: [hired], conversations: [unread('Applied to this bounty.')], lastPersonMessages: new Map() })
    );
    expect(allText(model)).not.toContain('Applied to this bounty');
  });
});
