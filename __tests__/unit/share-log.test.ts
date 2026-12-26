import { logShareEvent } from '../../supabase/functions/_shared/share-log';

const log = async (url: string) => {
  const insert = jest.fn(async (_row: Record<string, unknown>) => ({ error: null }));
  await logShareEvent({ from: () => ({ insert }) } as any, {
    contentType: 'bounty',
    contentId: 'b1',
    eventType: 'page_view',
    req: { url, headers: { get: () => null } } as any,
  });
  return insert.mock.calls[0][0];
};

describe('logShareEvent', () => {
  it('records the tags of a link shared from the app', async () => {
    expect(
      await log('https://x.co/share-bounty/b1?utm_source=share&utm_medium=organic&utm_campaign=bounty')
    ).toMatchObject({ utm_source: 'share', utm_medium: 'organic', utm_campaign: 'bounty' });
  });

  it('adds nothing for an untagged visit or a value that is not a plain tag', async () => {
    const row = await log('https://x.co/share-bounty/b1?utm_source=%3Cscript%3E');
    expect(Object.keys(row).filter(k => k.startsWith('utm_'))).toEqual([]);
  });
});
