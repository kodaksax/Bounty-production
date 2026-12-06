/** Profile edit says why a save failed when the person can act on it (AUTH-18). */
import { describeProfileSaveError, PROFILE_SAVE_COPY } from '../../../lib/utils/profile-save-error';

describe('describeProfileSaveError', () => {
  it('names a taken username', () => {
    expect(
      describeProfileSaveError({
        code: '23505',
        message: 'duplicate key value violates unique constraint "profiles_username_key"',
        details: 'Key (username)=(maya) already exists.',
      })
    ).toBe(PROFILE_SAVE_COPY.usernameTaken);
  });

  it('says to check the connection when the request never got through', () => {
    expect(describeProfileSaveError(new TypeError('Network request failed'))).toBe(PROFILE_SAVE_COPY.offline);
  });

  it('never shows the raw database text otherwise', () => {
    const shown = describeProfileSaveError({ code: '42501', message: 'permission denied for table profiles' });
    expect(shown).toBe(PROFILE_SAVE_COPY.generic);
    expect(describeProfileSaveError(null)).toBe(PROFILE_SAVE_COPY.generic);
  });
});
