/**
 * #1049: a poster adds to a locked job's description. Adding never rewrites
 * what was there and never sends anything but `description`.
 */
const mockGetById = jest.fn();
const mockUpdate = jest.fn();

jest.mock('../../../lib/services/bounty-service', () => ({
  bountyService: {
    getById: (...a: unknown[]) => mockGetById(...a),
    update: (...a: unknown[]) => mockUpdate(...a),
  },
}));

import {
  AddDetailsRefusedError,
  MAX_ADDED_DETAILS_LENGTH,
  addBountyDetails,
  appendBountyDetails,
  canAddBountyDetails,
  checkAddedDetails,
} from '../../../lib/services/bounty-add-details';

const NOV_30 = new Date(2026, 10, 30, 12, 0, 0);

describe('canAddBountyDetails', () => {
  it.each([
    ['open', true],
    ['in_progress', true],
    ['cancellation_requested', false],
    ['completed', false],
    ['cancelled', false],
    ['archived', false],
    ['deleted', false],
  ])('%s → %s', (status, expected) => {
    expect(canAddBountyDetails({ status } as any)).toBe(expected);
  });

  it('no bounty → false', () => {
    expect(canAddBountyDetails(null)).toBe(false);
  });
});

describe('appendBountyDetails', () => {
  it('keeps the existing text and adds a dated line under it', () => {
    expect(appendBountyDetails('Remove a trailer and a stump.', '  The trailer is 14 feet long.  ', NOV_30)).toBe(
      'Remove a trailer and a stump.\n\nAdded Nov 30: The trailer is 14 feet long.'
    );
  });

  it('adds after earlier additions', () => {
    const once = appendBountyDetails('Job.', 'First.', NOV_30);
    expect(appendBountyDetails(once, 'Second.', new Date(2026, 11, 1))).toBe(
      'Job.\n\nAdded Nov 30: First.\n\nAdded Dec 1: Second.'
    );
  });

  it('an empty description gets just the dated line', () => {
    expect(appendBountyDetails(null, 'Stump is 36 inches.', NOV_30)).toBe('Added Nov 30: Stump is 36 inches.');
  });
});

describe('checkAddedDetails', () => {
  it('refuses empty text', () => {
    expect(checkAddedDetails('Job.', '   ')).toMatch(/Write what you want to add/);
  });

  it('refuses text over the limit', () => {
    expect(checkAddedDetails('Job.', 'x'.repeat(MAX_ADDED_DETAILS_LENGTH + 1))).toMatch(/under 500/);
  });

  it('refuses contact details, the same rule the server enforces', () => {
    expect(checkAddedDetails('Job.', 'Call me at 555-123-4567')).toMatch(/Contact details/);
  });

  it('refuses once the description is already very long', () => {
    expect(checkAddedDetails('x'.repeat(3990), 'More details here.')).toMatch(/a lot of added details/);
  });

  it('accepts ordinary details', () => {
    expect(checkAddedDetails('Job.', 'The stump is about 12 to 15 years old.')).toBeNull();
  });
});

describe('addBountyDetails', () => {
  beforeEach(() => {
    mockGetById.mockReset();
    mockUpdate.mockReset();
  });

  it('appends to the LIVE description and sends only description', async () => {
    mockGetById.mockResolvedValue({ id: 'b1', status: 'in_progress', description: 'Live text.', amount: 50 });
    mockUpdate.mockImplementation(async (_id, updates) => ({ id: 'b1', ...updates }));
    await addBountyDetails('b1', 'Trailer is 14 feet.');
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const [id, updates] = mockUpdate.mock.calls[0];
    expect(id).toBe('b1');
    expect(Object.keys(updates)).toEqual(['description']);
    expect(updates.description).toMatch(/^Live text\.\n\nAdded [A-Z][a-z]{2} \d{1,2}: Trailer is 14 feet\.$/);
  });

  it('refuses a job that has ended since the page loaded', async () => {
    mockGetById.mockResolvedValue({ id: 'b1', status: 'completed', description: 'Job.' });
    await expect(addBountyDetails('b1', 'More.')).rejects.toBeInstanceOf(AddDetailsRefusedError);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses a job that is gone', async () => {
    mockGetById.mockResolvedValue(null);
    await expect(addBountyDetails('b1', 'More.')).rejects.toThrow(/no longer available/);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses contact details without saving', async () => {
    mockGetById.mockResolvedValue({ id: 'b1', status: 'open', description: 'Job.' });
    await expect(addBountyDetails('b1', 'email me at a@b.com')).rejects.toThrow(/Contact details/);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
