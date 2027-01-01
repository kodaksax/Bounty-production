import { checkBio, describeBioRefusal } from '../../../lib/utils/bio-contact-rules';
import { findChatContactInfo } from '../../../lib/utils/chat-contact-rules';
import { describeProfileSaveError } from '../../../lib/utils/profile-save-error';
import fixture from '../../fixtures/application-contact-cases.json';

describe('bio contact rules (20270101120000)', () => {
  it.each(fixture.cases.map((c) => c.text))('treats a bio like a chat message: %s', (text) => {
    expect(checkBio(text) !== null).toBe(findChatContactInfo(text).length > 0);
  });

  it.each(['', null, undefined, '10 years of moving and yard work', 'support@bountyfinder.app'])('allows %s', (bio) => {
    expect(checkBio(bio)).toBeNull();
  });

  it('says what to remove', () => {
    expect(checkBio('415-555-0123 or sam@gmail.com')).toBe(
      "Remove the phone number and email address from your bio. To keep everyone safe, bios can't include contact details or links.",
    );
  });

  it("explains the server's refusal the same way", () => {
    const refusal = { code: '23514', message: 'profile_bio_contact_info', details: 'phone' };
    expect(describeProfileSaveError(refusal)).toBe(checkBio('415-555-0123'));
    expect(describeBioRefusal({ message: 'profile_bio_contact_info' })).toContain('Remove contact details from your bio');
    expect(describeBioRefusal({ message: 'network down' })).toBeNull();
    expect(describeBioRefusal(null)).toBeNull();
  });
});
