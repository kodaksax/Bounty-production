/**
 * lib/analytics/job-context.ts (#1147): what kind of job a listing is, for
 * `bounty_published`, from its words. No free text in the result.
 */
import { inferJobKind, jobContextProps } from '../../../lib/analytics/job-context';

describe('inferJobKind', () => {
  it.each([
    ['Help me move a couch upstairs', 'moving'],
    ['Take my trash to the dump', 'moving'],
    ['Deep clean my kitchen', 'cleaning'],
    ['Mow the lawn and rake leaves', 'yard'],
    ['Assemble an IKEA wardrobe', 'assembly'],
    ['Fix a dripping kitchen tap', 'handyman'],
    ['Mount my TV on the wall', 'handyman'],
    ['Pick up my dry cleaning', 'delivery'],
    ['Walk my dog twice this week', 'pet_care'],
    ['Set up my new wifi router', 'tech'],
    ['Design a logo for my bakery', 'design'],
    ['Proofread my resume', 'writing'],
    ['Math homework help for my son', 'tutoring'],
    ['Wait in line for concert tickets', 'other'],
  ])('%s -> %s', (title, kind) => {
    expect(inferJobKind(title)).toBe(kind);
  });

  it('uses the details when the title says nothing', () => {
    expect(inferJobKind('Need a hand Saturday', 'Two boxes and a sofa to my new place')).toBe('moving');
  });

  it('matches whole words only', () => {
    // "appointment" is not "app", "remove" is not "move", "tapestry" is not "tap".
    expect(inferJobKind('Book an appointment')).toBe('other');
    expect(inferJobKind('Hold my tapestry while I remove nothing')).toBe('other');
  });

  it('empty input is other', () => {
    expect(inferJobKind('', '')).toBe('other');
    expect(inferJobKind(null, undefined)).toBe('other');
  });
});

describe('jobContextProps', () => {
  const base = {
    title: 'Fix a dripping kitchen tap',
    description: 'It drips all night',
    category: '',
    attachments: [],
    workType: 'in_person' as const,
  };

  it('fills the category from the words when none was chosen', () => {
    expect(jobContextProps(base)).toMatchObject({
      category_source: 'none',
      category_effective: 'labor',
      job_kind: 'handyman',
    });
    expect(jobContextProps({ ...base, category: 'other' })).toMatchObject({ category_source: 'none' });
  });

  it('keeps a chosen category', () => {
    expect(jobContextProps({ ...base, category: 'Tech' })).toMatchObject({
      category_source: 'chosen',
      category_effective: 'tech',
      job_kind: 'handyman',
    });
  });

  it('describes the listing with labels, counts and buckets only', () => {
    const props = jobContextProps({
      ...base,
      description: 'x'.repeat(120),
      attachments: [{} as any, {} as any],
      scheduleType: 'scheduled',
      startDate: '2026-12-24T10:00:00Z',
      latitude: 34.05,
      longitude: -118.24,
      zipCode: '90012',
      requiresIdVerified: true,
      trustTier: 'verified' as any,
    });
    expect(props).toEqual({
      category_source: 'none',
      category_effective: 'labor',
      job_kind: 'handyman',
      photo_count: 2,
      has_photos: true,
      details_length: '50-199',
      schedule_type: 'scheduled',
      has_start_date: true,
      has_exact_location: true,
      has_zip: true,
      requires_id_verified: true,
      trust_tier: 'verified',
    });
    // Nothing typed by the poster is sent.
    expect(JSON.stringify(props)).not.toMatch(/drip|xxxx|90012|34\.05/);
  });

  it('an online job never claims an exact location', () => {
    expect(
      jobContextProps({ ...base, workType: 'online', latitude: 1, longitude: 2 }).has_exact_location
    ).toBe(false);
  });

  it('defaults for an empty listing', () => {
    expect(jobContextProps({ ...base, description: '' })).toMatchObject({
      details_length: '0',
      schedule_type: 'unspecified',
      has_photos: false,
      has_exact_location: false,
      has_zip: false,
      trust_tier: 'standard',
    });
  });
});
