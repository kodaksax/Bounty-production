/**
 * A helper's unsent note and photos survive the app being closed (#1169).
 */
import { act, renderHook } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { useWorkDraft, type SentBackWork } from '../../../hooks/useWorkDraft';
import { clearWorkDraftsForUser, readWorkDraft, saveWorkDraft } from '../../../lib/storage/work-draft';
import { restoredWorkCopy } from '../../../lib/utils/work-submission';

const mockDisk = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async (k: string) => mockDisk.get(k) ?? null),
  setItem: jest.fn(async (k: string, v: string) => void mockDisk.set(k, v)),
  removeItem: jest.fn(async (k: string) => void mockDisk.delete(k)),
  getAllKeys: jest.fn(async () => [...mockDisk.keys()]),
  multiRemove: jest.fn(async (keys: string[]) => keys.forEach((k) => mockDisk.delete(k))),
}));

const PHOTO = { id: 'p1', type: 'image' as const, name: 'fence.jpg', url: 'https://cdn.example.com/fence.jpg', uri: 'file:///cache/fence.jpg' };
const LOCAL = { id: 'p2', type: 'image' as const, name: 'local.jpg', url: 'attachment-cache/local.jpg', uri: 'file:///cache/local.jpg' };

type Props = { bountyId?: string; hunterId?: string | null; active?: boolean; sentBack?: SentBackWork | null };
const open = async (props: Props = {}) => {
  const view = renderHook(
    (p: Props) => useWorkDraft({ bountyId: p.bountyId ?? 'job-1', hunterId: p.hunterId ?? 'ana', active: p.active, loadSentBack: () => p.sentBack ?? null }),
    { initialProps: props }
  );
  await act(async () => {});
  return view;
};
const settle = () => act(async () => void jest.advanceTimersByTime(1000));

beforeEach(() => {
  mockDisk.clear();
  jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
  jest.setSystemTime(new Date('2026-12-16T12:00:00Z'));
});
afterEach(() => jest.useRealTimers());

describe('coming back to it', () => {
  it('the note and uploaded photos are there after the app was closed', async () => {
    const first = await open();
    act(() => first.result.current.setMessage('Two coats, edges done'));
    act(() => first.result.current.setProofItems((prev) => [...prev, PHOTO]));
    expect(first.result.current.restored).toBe(false);
    await settle();
    first.unmount();

    const again = await open();
    expect(again.result.current.message).toBe('Two coats, edges done');
    expect(again.result.current.proofItems).toEqual([{ id: 'p1', type: 'image', name: 'fence.jpg', url: PHOTO.url }]);
    expect(again.result.current.restored).toBe(true);
  });

  it('photos the chat sent under their old field name are kept too', async () => {
    const { url, ...old } = PHOTO;
    const sentBack = { message: 'First try', proofItems: [{ ...old, remoteUri: url }], sentAt: '2026-12-15T12:00:00Z' };
    const first = await open({ sentBack });
    expect(first.result.current.proofItems[0].url).toBe(url);
    act(() => first.result.current.setMessage('Second try'));
    await settle();
    first.unmount();
    expect((await open({ sentBack })).result.current.proofItems[0]).toMatchObject({ id: 'p1', url });
  });

  it('leaving straight after the last word still saves it', async () => {
    const first = await open();
    act(() => first.result.current.setMessage('Done, key under the mat'));
    first.unmount();
    await act(async () => {});
    expect((await open()).result.current.message).toBe('Done, key under the mat');
  });

  it('so does the phone putting the app in the background', async () => {
    const first = await open();
    act(() => first.result.current.setMessage('Half a note'));
    const onChange = (AppState.addEventListener as jest.Mock).mock.calls.slice(-1)[0][1];
    await act(async () => onChange('background'));
    expect((await readWorkDraft('ana', 'job-1'))?.message).toBe('Half a note');
  });

  it('two changes in one tap both survive', async () => {
    const { result } = await open();
    act(() => {
      result.current.setProofItems((prev) => [...prev, PHOTO]);
      result.current.setProofItems((prev) => [...prev, { ...PHOTO, id: 'p3' }]);
      result.current.setMessage('Both');
    });
    expect(result.current.proofItems.map((p) => p.id)).toEqual(['p1', 'p3']);
    expect(result.current.message).toBe('Both');
  });
});

describe('what is kept, and for whom', () => {
  it('a photo that never left the phone is not offered again', async () => {
    const first = await open();
    act(() => first.result.current.setProofItems(() => [PHOTO, LOCAL]));
    await settle();
    first.unmount();
    expect((await open()).result.current.proofItems.map((p) => p.id)).toEqual(['p1']);
  });

  it('another job and another person each start empty', async () => {
    await saveWorkDraft('ana', 'job-1', { message: 'For job 1', proofItems: [] });
    expect((await open({ bountyId: 'job-2' })).result.current.message).toBe('');
    expect((await open({ hunterId: 'ben' })).result.current.message).toBe('');
  });

  it('moving to another job on the same screen shows that job, and keeps the first', async () => {
    const view = await open();
    act(() => view.result.current.setMessage('For job 1'));
    view.rerender({ bountyId: 'job-2' });
    await act(async () => {});
    expect(view.result.current.message).toBe('');
    expect((await readWorkDraft('ana', 'job-1'))?.message).toBe('For job 1');
  });

  it('deleting everything removes the draft', async () => {
    const { result } = await open();
    act(() => result.current.setMessage('Oops'));
    await settle();
    act(() => result.current.setMessage(''));
    await settle();
    expect(mockDisk.size).toBe(0);
  });

  it('signing out removes all of theirs and nobody else’s', async () => {
    await saveWorkDraft('ana', 'job-1', { message: 'a', proofItems: [] });
    await saveWorkDraft('ana', 'job-2', { message: 'b', proofItems: [] });
    await saveWorkDraft('ben', 'job-1', { message: 'c', proofItems: [] });
    await clearWorkDraftsForUser('ana');
    expect([...mockDisk.keys()]).toEqual(['@bounty_work_draft:ben:job-1']);
  });

  it('a month-old draft and a damaged one are treated as none', async () => {
    await saveWorkDraft('ana', 'job-1', { message: 'Old', proofItems: [] });
    jest.setSystemTime(new Date('2027-01-20T12:00:00Z'));
    expect(await readWorkDraft('ana', 'job-1')).toBeNull();
    mockDisk.set('@bounty_work_draft:ana:job-1', '{not json');
    expect(await readWorkDraft('ana', 'job-1')).toBeNull();
  });
});

describe('work the poster sent back', () => {
  const sentBack: SentBackWork = { message: 'First version', proofItems: [PHOTO], sentAt: '2026-12-15T10:00:00Z' };

  it('is where the next version starts', async () => {
    const { result } = await open({ sentBack });
    expect(result.current.message).toBe('First version');
    expect(result.current.proofItems).toHaveLength(1);
    // Nothing was "kept": this is what they sent.
    expect(result.current.restored).toBe(false);
  });

  it('gives way to a newer draft of the next version', async () => {
    await saveWorkDraft('ana', 'job-1', { message: 'Second version, half done', proofItems: [] });
    const { result } = await open({ sentBack });
    expect(result.current.message).toBe('Second version, half done');
    expect(result.current.restored).toBe(true);
  });

  it('beats a draft from before it was sent (finished on another phone)', async () => {
    jest.setSystemTime(new Date('2026-12-14T12:00:00Z'));
    await saveWorkDraft('ana', 'job-1', { message: 'Stale', proofItems: [] });
    jest.setSystemTime(new Date('2026-12-16T12:00:00Z'));
    expect((await open({ sentBack })).result.current.message).toBe('First version');
  });

  it('never overwrites what was typed while it loaded', async () => {
    let arrive!: (v: SentBackWork) => void;
    const view = renderHook(() =>
      useWorkDraft({ bountyId: 'job-1', hunterId: 'ana', loadSentBack: () => new Promise<SentBackWork>((r) => (arrive = r)) })
    );
    await act(async () => {});
    act(() => view.result.current.setMessage('Typing already'));
    await act(async () => arrive(sentBack));
    expect(view.result.current.message).toBe('Typing already');
    expect(view.result.current.proofItems).toHaveLength(1);
  });
});

describe('after it was sent', () => {
  it('nothing is kept, even if the screen is still there for a moment', async () => {
    const view = await open();
    act(() => view.result.current.setMessage('All done'));
    await act(async () => view.result.current.clear());
    await settle();
    view.unmount();
    await act(async () => {});
    expect(mockDisk.size).toBe(0);
  });

  it('a sheet opened again starts over', async () => {
    const view = await open({ active: true });
    act(() => view.result.current.setMessage('All done'));
    await act(async () => view.result.current.clear());
    view.rerender({ active: false });
    view.rerender({ active: true });
    await act(async () => {});
    expect(view.result.current.message).toBe('');
  });

  it('a sheet only closed, not sent, keeps it', async () => {
    const view = await open({ active: true });
    act(() => view.result.current.setMessage('Not yet'));
    view.rerender({ active: false });
    view.rerender({ active: true });
    await act(async () => {});
    expect(view.result.current.message).toBe('Not yet');
  });
});

it('a sheet closed before it had finished loading keeps what was typed', async () => {
  const view = renderHook((p: { active: boolean }) => useWorkDraft({ bountyId: 'job-1', hunterId: 'ana', active: p.active }), {
    initialProps: { active: true },
  });
  act(() => view.result.current.setMessage('Quick'));
  view.rerender({ active: false });
  view.rerender({ active: true });
  await act(async () => {});
  expect(view.result.current.message).toBe('Quick');
});

it('says what it kept', () => {
  expect(restoredWorkCopy(true, 0)).toBe('We kept your note from last time.');
  expect(restoredWorkCopy(true, 1)).toBe('We kept your note and your photo from last time.');
  expect(restoredWorkCopy(false, 3)).toBe('We kept your 3 photos from last time.');
});
