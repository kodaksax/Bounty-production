import { act, renderHook } from '@testing-library/react-native';
import { clearAllMessageDrafts, useMessageDraft } from '../../../hooks/useMessageDraft';

describe('useMessageDraft', () => {
  beforeEach(() => clearAllMessageDrafts());

  it('restores unsent text after leaving and reopening a chat', () => {
    const first = renderHook(() => useMessageDraft('u1', 'c1'));
    act(() => first.result.current[1]('half a message'));
    first.unmount();

    const again = renderHook(() => useMessageDraft('u1', 'c1'));
    expect(again.result.current[0]).toBe('half a message');
  });

  it('forgets the draft once the composer is cleared (sent)', () => {
    const first = renderHook(() => useMessageDraft('u1', 'c1'));
    act(() => first.result.current[1]('hello'));
    act(() => first.result.current[1](''));
    first.unmount();
    expect(renderHook(() => useMessageDraft('u1', 'c1')).result.current[0]).toBe('');
  });

  it('keeps drafts separate per conversation and per user', () => {
    const hook = renderHook((props: { c: string }) => useMessageDraft('u1', props.c), {
      initialProps: { c: 'c1' },
    });
    act(() => hook.result.current[1]('for c1'));
    hook.rerender({ c: 'c2' });
    expect(hook.result.current[0]).toBe('');
    act(() => hook.result.current[1]((prev: string) => prev + 'for c2'));
    hook.rerender({ c: 'c1' });
    expect(hook.result.current[0]).toBe('for c1');
    hook.unmount();

    expect(renderHook(() => useMessageDraft('u2', 'c1')).result.current[0]).toBe('');
  });

  it('loads the draft once the user id resolves', () => {
    const seed = renderHook(() => useMessageDraft('u1', 'c1'));
    act(() => seed.result.current[1]('saved'));
    seed.unmount();

    const hook = renderHook((props: { u: string | null }) => useMessageDraft(props.u, 'c1'), {
      initialProps: { u: null as string | null },
    });
    expect(hook.result.current[0]).toBe('');
    hook.rerender({ u: 'u1' });
    expect(hook.result.current[0]).toBe('saved');
  });
});

describe('useMessageDraft setter', () => {
  beforeEach(() => clearAllMessageDrafts());

  it('is stable, so a callback that kept the first one still writes to the right chat', () => {
    const hook = renderHook((props: { u: string | null }) => useMessageDraft(props.u, 'c1'), {
      initialProps: { u: null as string | null },
    });
    const firstSetter = hook.result.current[1];
    hook.rerender({ u: 'u1' });
    expect(hook.result.current[1]).toBe(firstSetter);
    act(() => firstSetter((prev: string) => prev + '👍'));
    expect(hook.result.current[0]).toBe('👍');
    hook.unmount();
    expect(renderHook(() => useMessageDraft('u1', 'c1')).result.current[0]).toBe('👍');
  });
});
