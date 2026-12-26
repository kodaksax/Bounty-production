jest.mock('app/hooks/useBountyDraft', () => ({
  readBountyDraftInProgress: jest.fn(),
  seedBountyDraft: jest.fn(),
}));
jest.mock('../../components/search/post-from-search', () => ({ askReplaceDraft: jest.fn() }));

import { readBountyDraftInProgress, seedBountyDraft } from 'app/hooks/useBountyDraft';
import { draftFromBounty, repostBounty } from '../../components/poster/repost-bounty';

const read = readBountyDraftInProgress as jest.Mock;
const seed = seedBountyDraft as jest.Mock;

const JOB = {
  title: '  Paint my fence ',
  description: 'Two coats, white.',
  amount: '60',
  is_for_honor: false,
  location: 'Mission Viejo, CA',
  zip_code: '92691',
  neighborhood: 'Pacific Hills',
  work_type: 'in_person' as const,
  category: 'home',
  timeline: 'This weekend',
  skills_required: 'Painting',
  requires_id_verified: true,
};

describe('Repost this bounty', () => {
  beforeEach(() => jest.clearAllMocks());

  it('copies the job into a draft', () => {
    expect(draftFromBounty(JOB)).toEqual({
      title: 'Paint my fence',
      description: 'Two coats, white.',
      amount: 60,
      isForHonor: false,
      workType: 'in_person',
      location: 'Mission Viejo, CA',
      zipCode: '92691',
      neighborhood: 'Pacific Hills',
      category: 'home',
      timeline: 'This weekend',
      skills: 'Painting',
      requiresIdVerified: true,
    });
  });

  it('keeps an online, for-honor job as such and never copies a bad amount', () => {
    const d = draftFromBounty({ title: 'Logo', amount: null, is_for_honor: true, work_type: 'online' });
    expect(d).toMatchObject({ title: 'Logo', amount: 0, isForHonor: true, workType: 'online' });
  });

  it('with no unfinished post, seeds the draft and opens the composer', async () => {
    read.mockResolvedValue(null);
    seed.mockResolvedValue({ title: 'Paint my fence' });
    const openComposer = jest.fn();
    await expect(repostBounty('u1', JOB, { openComposer })).resolves.toBe('started');
    expect(seed).toHaveBeenCalledWith('u1', expect.objectContaining({ title: 'Paint my fence', amount: 60 }));
    expect(openComposer).toHaveBeenCalledTimes(1);
  });

  it('carries the helper who finished the job, so the poster can tell them (#1317)', async () => {
    read.mockResolvedValue(null);
    seed.mockResolvedValue({ title: 'Paint my fence' });
    const pastHelper = { id: 'helper-1', name: 'Ada' };
    await repostBounty('u1', JOB, { pastHelper, openComposer: jest.fn() });
    expect(seed).toHaveBeenCalledWith('u1', expect.objectContaining({ pastHelper }));

    // A job nobody finished names nobody.
    seed.mockClear();
    await repostBounty('u1', JOB, { pastHelper: null, openComposer: jest.fn() });
    expect(seed.mock.calls[0][1]).not.toHaveProperty('pastHelper');
  });

  it('asks before replacing an unfinished post, and Keep mine opens theirs untouched', async () => {
    read.mockResolvedValue({ title: 'Walk my dog' });
    const askReplace = jest.fn().mockResolvedValue('keep');
    const openComposer = jest.fn();
    await expect(repostBounty('u1', JOB, { askReplace, openComposer })).resolves.toBe('kept');
    expect(askReplace).toHaveBeenCalledWith('Walk my dog', 'Paint my fence');
    expect(seed).not.toHaveBeenCalled();
    expect(openComposer).toHaveBeenCalledTimes(1);
  });

  it('Replace overwrites the unfinished post; dismissing does nothing', async () => {
    read.mockResolvedValue({ title: 'Walk my dog' });
    const openComposer = jest.fn();
    await expect(
      repostBounty('u1', JOB, { askReplace: jest.fn().mockResolvedValue('replace'), openComposer })
    ).resolves.toBe('replaced');
    expect(seed).toHaveBeenCalledWith('u1', expect.objectContaining({ title: 'Paint my fence' }), { replaceExisting: true });

    seed.mockClear();
    openComposer.mockClear();
    await expect(
      repostBounty('u1', JOB, { askReplace: jest.fn().mockResolvedValue('dismiss'), openComposer })
    ).resolves.toBe('dismissed');
    expect(seed).not.toHaveBeenCalled();
    expect(openComposer).not.toHaveBeenCalled();
  });
});
