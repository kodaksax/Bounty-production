/** No phone numbers, emails or links in public profile fields (20270101120000). Numbers made up. */
import {
  describeProfileContactBlock,
  describeProfileContactRefusal,
  findProfileContactInfo,
  isProfileContactRefusal,
} from '../../../lib/utils/profile-contact-rules';
import { describeProfileSaveError } from '../../../lib/utils/profile-save-error';

describe('findProfileContactInfo', () => {
  it('finds a phone number in the bio', () => {
    expect(findProfileContactInfo({ about: 'Handyman in Arlington. Text me 213 555 0123' })).toEqual({ fields: ['about'], kinds: ['phone'] });
  });

  it('finds disguised numbers, emails and links in any public field', () => {
    expect(findProfileContactInfo({
      about: 'two one three five five five zero one two three',
      display_name: 'sam57 at gmail dot com',
      location: 'Arlington',
      skills: ['moving', 'see https://example.com'],
    })).toEqual({ fields: ['about', 'display_name', 'skills'], kinds: ['phone', 'email', 'link'] });
  });

  it('does not join digits from two skills', () => {
    expect(findProfileContactInfo({ skills: ['carry 213 lbs', '555 0123'] }).fields).toEqual([]);
  });

  it.each([
    { about: 'Handyman in Arlington, 10 years of experience. Available 7 days a week, 8am-6pm.' },
    { about: 'Questions? Email support@bountyfinder.app' },
    { location: 'Arlington, VA 22201' },
    { skills: ['moving', '2x4 framing'] },
    { about: null, display_name: undefined },
  ])('allows %j', (values) => {
    expect(findProfileContactInfo(values).fields).toEqual([]);
  });
});

describe('profile contact copy', () => {
  it('says what to remove and where', () => {
    expect(describeProfileContactBlock(['phone'], ['about'])).toBe(
      'Remove the phone number from your bio to save. Contact details are shared in chat once a job is hired and its money is held, so every job stays protected.',
    );
    expect(describeProfileContactBlock(['phone', 'link'], ['about', 'skills'])).toContain('the phone number and link from your bio and skills');
  });

  it('reads the server refusal', () => {
    const error = { code: '23514', message: 'profile_contact_info', details: 'email,phone', hint: 'about,display_name' };
    expect(isProfileContactRefusal(error)).toBe(true);
    expect(describeProfileContactRefusal(error)).toContain('the phone number and email address from your bio and name');
    expect(describeProfileSaveError(error)).toBe(describeProfileContactRefusal(error));
  });

  it('is not fooled by other errors', () => {
    expect(isProfileContactRefusal({ message: 'duplicate key value' })).toBe(false);
    expect(isProfileContactRefusal(null)).toBe(false);
  });
});
