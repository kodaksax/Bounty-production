import {
  BOUNTY_POSTED_EVENT,
  SIGNED_UP_EVENT,
  firstNameFrom,
  regionFromZip,
  skipReason,
  type RecipientState,
} from '../../supabase/functions/_shared/lifecycle-email-events';

const sendable: RecipientState = {
  email: 'person@example.com',
  isInternal: false,
  isDeleted: false,
  isRestricted: false,
  optedOutOfMarketing: false,
  hasPosted: false,
};

describe('regionFromZip', () => {
  it.each([
    ['20001', 'dmv'],
    ['21201', 'dmv'],
    ['24601-1234', 'dmv'],
    ['24701', 'outside'],
    ['92691', 'outside'],
    ['', 'unknown'],
    [null, 'unknown'],
    ['2000', 'unknown'],
  ])('%s is %s', (zip, region) => {
    expect(regionFromZip(zip)).toBe(region);
  });
});

describe('firstNameFrom', () => {
  it('returns only the first word, so a surname never leaves', () => {
    expect(firstNameFrom('pat example', null)).toBe('Pat');
  });

  it('falls through to the next candidate when the first is not a name', () => {
    expect(firstNameFrom(null, 'Sam')).toBe('Sam');
    expect(firstNameFrom('user_8841', 'Sam')).toBe('Sam');
  });

  it.each(['user_8841', 'jdoe99', 'J', 'Mr Example', 'a@b.com', '', undefined])(
    'rejects %s',
    name => {
      expect(firstNameFrom(name)).toBeUndefined();
    }
  );
});

describe('skipReason', () => {
  it('sends a normal account', () => {
    expect(skipReason(SIGNED_UP_EVENT, sendable)).toBeNull();
    expect(skipReason(BOUNTY_POSTED_EVENT, sendable)).toBeNull();
  });

  it.each<[Partial<RecipientState>, string]>([
    [{ email: null }, 'no_email'],
    [{ isDeleted: true }, 'deleted'],
    [{ isInternal: true }, 'internal'],
    [{ isRestricted: true }, 'restricted'],
    [{ optedOutOfMarketing: true }, 'opted_out'],
    [{ hasPosted: true }, 'already_posted'],
  ])('does not start a series for %o', (state, reason) => {
    expect(skipReason(SIGNED_UP_EVENT, { ...sendable, ...state })).toBe(reason);
  });

  it('still ends a series for someone who posted and opted out', () => {
    const state = { ...sendable, hasPosted: true, optedOutOfMarketing: true };
    expect(skipReason(BOUNTY_POSTED_EVENT, state)).toBeNull();
  });
});
