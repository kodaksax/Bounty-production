import { utmTags } from '../../lib/utils/utm-tags';

describe('utmTags', () => {
  it('keeps the tags a shared link carries and drops everything else', () => {
    expect(
      utmTags({
        utm_source: 'share',
        utm_medium: 'organic',
        utm_campaign: 'bounty',
        utm_term: 'x',
        token: 'secret',
      })
    ).toEqual({ utm_source: 'share', utm_medium: 'organic', utm_campaign: 'bounty' });
  });

  it('ignores values that are not a plain short tag', () => {
    expect(
      utmTags({ utm_source: 'someone@example.com', utm_medium: ['a', 'b'], utm_campaign: 'x'.repeat(65) })
    ).toEqual({});
  });

  it('copes with no query', () => {
    expect(utmTags(null)).toEqual({});
    expect(utmTags(undefined)).toEqual({});
  });
});
