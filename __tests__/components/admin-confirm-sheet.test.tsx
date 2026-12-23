/**
 * The admin console's one confirm / choice sheet (FIN-10, UX-04).
 *
 * FIN-10: react-native-web's Alert.alert is a no-op, so every admin money and
 * trust action was dead on web. UX-04: Android alerts show three buttons, so
 * the report sheet lost Suspend / Ban / Dismiss and the reason pickers lost
 * options and Cancel. The sheet must resolve Confirm and Cancel, show every
 * option plus Cancel, gate typed-phrase confirms, and report errors in-page.
 */
import { act, fireEvent, render } from '@testing-library/react-native';
import fs from 'fs';
import path from 'path';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

jest.mock('../../hooks/use-app-theme', () => ({ useAppTheme: () => ({ theme: lightTheme }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

import {
  AdminSheetProvider,
  errorMessage,
  phraseMatches,
  useAdminSheet,
  type AdminSheetApi,
} from '../../components/admin/ConfirmSheet';

function setup(routeKey = '/admin/a') {
  const ref: { api: AdminSheetApi | null } = { api: null };
  function Probe() {
    ref.api = useAdminSheet();
    return null;
  }
  const utils = render(
    <AdminSheetProvider routeKey={routeKey}>
      <Probe />
    </AdminSheetProvider>
  );
  return { ...utils, api: () => ref.api as AdminSheetApi };
}

describe('phraseMatches / errorMessage', () => {
  it('ignores case and surrounding spaces, and needs the whole phrase', () => {
    expect(phraseMatches(' ban ', 'BAN')).toBe(true);
    expect(phraseMatches('-38.00', '-38.00')).toBe(true);
    expect(phraseMatches('38.00', '-38.00')).toBe(false);
    expect(phraseMatches('BA', 'BAN')).toBe(false);
    expect(phraseMatches('', undefined)).toBe(true);
  });

  it('never renders an object as text', () => {
    expect(errorMessage(new Error('boom'), 'x')).toBe('boom');
    expect(errorMessage('plain', 'x')).toBe('plain');
    expect(errorMessage({ code: 1 }, 'fallback')).toBe('fallback');
    expect(errorMessage(new Error(''), 'fallback')).toBe('fallback');
    // supabase-js errors are plain objects (#1315).
    expect(errorMessage({ code: '42501', message: 'permission denied for function x' }, 'fallback')).toBe(
      'permission denied for function x'
    );
    expect(errorMessage({ message: '   ' }, 'fallback')).toBe('fallback');
    expect(errorMessage(null, 'fallback')).toBe('fallback');
  });
});

describe('AdminSheetProvider confirm', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('resolves true on Confirm and shows who and what', async () => {
    const screen = setup();
    let result: Promise<boolean> | undefined;
    act(() => {
      result = screen.api().confirm({
        title: 'Ban @sam?',
        target: [{ label: 'Account', value: '@sam' }, { label: 'Becomes', value: 'Banned' }],
        confirmLabel: 'Ban',
        destructive: true,
      });
    });
    expect(screen.getByText('Ban @sam?')).toBeTruthy();
    expect(screen.getByText('@sam')).toBeTruthy();
    expect(screen.getByText('Banned')).toBeTruthy();
    fireEvent.press(screen.getByTestId('admin-sheet-confirm'));
    await expect(result).resolves.toBe(true);
  });

  it('resolves false on Cancel, on the backdrop and on Android back / Escape', async () => {
    const screen = setup();
    for (const close of [
      () => fireEvent.press(screen.getByTestId('admin-sheet-cancel')),
      // The open sheet is accessibilityViewIsModal, which hides the backdrop
      // from screen readers (Cancel is their way out), so include hidden here.
      () => fireEvent.press(screen.getByTestId('admin-sheet-backdrop', { includeHiddenElements: true })),
      () => screen.UNSAFE_getByType('Modal' as never).props.onRequestClose(),
    ]) {
      let result: Promise<boolean> | undefined;
      act(() => {
        result = screen.api().confirm({ title: 'Sure?' });
      });
      act(() => close());
      await expect(result).resolves.toBe(false);
      act(() => jest.runOnlyPendingTimers());
    }
  });

  it('settles once, however often Confirm is pressed', async () => {
    const screen = setup();
    const onResolved = jest.fn();
    act(() => {
      void screen.api().confirm({ title: 'Pay?' }).then(onResolved);
    });
    const button = screen.getByTestId('admin-sheet-confirm');
    fireEvent.press(button);
    fireEvent.press(button);
    await act(async () => undefined);
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onResolved).toHaveBeenCalledWith(true);
  });

  it('keeps Confirm disabled until the typed phrase matches', async () => {
    const screen = setup();
    let result: Promise<boolean> | undefined;
    act(() => {
      result = screen.api().confirm({ title: 'Reverse?', typedPhrase: 'REVERSE' });
    });
    expect(screen.getByTestId('admin-sheet-confirm').props.disabled).toBe(true);
    fireEvent.changeText(screen.getByTestId('admin-sheet-phrase'), 'revers');
    expect(screen.getByTestId('admin-sheet-confirm').props.disabled).toBe(true);
    fireEvent.changeText(screen.getByTestId('admin-sheet-phrase'), 'reverse');
    expect(screen.getByTestId('admin-sheet-confirm').props.disabled).toBe(false);
    fireEvent.press(screen.getByTestId('admin-sheet-confirm'));
    await expect(result).resolves.toBe(true);
  });

  it('cancels a superseded request instead of leaving it hanging', async () => {
    const screen = setup();
    let first: Promise<boolean> | undefined;
    act(() => {
      first = screen.api().confirm({ title: 'First' });
    });
    act(() => {
      void screen.api().confirm({ title: 'Second' });
    });
    await expect(first).resolves.toBe(false);
    expect(screen.getByText('Second')).toBeTruthy();
  });

  it('chains choose then confirm in the one open sheet, with a fresh phrase box', async () => {
    const screen = setup();
    let done: Promise<boolean> | undefined;
    act(() => {
      done = (async () => {
        const reason = await screen.api().choose({
          title: 'Reason',
          options: [{ value: 'spam', label: 'Spam' }],
        });
        if (reason !== 'spam') return false;
        return screen.api().confirm({ title: 'Ban for spam?', typedPhrase: 'BAN' });
      })();
    });
    fireEvent.press(screen.getByText('Spam'));
    await act(async () => undefined);
    // Swapped in place: the Modal never closed between the two.
    expect(screen.UNSAFE_getByType('Modal' as never).props.visible).toBe(true);
    expect(screen.getByText('Ban for spam?')).toBeTruthy();
    expect(screen.getByTestId('admin-sheet-phrase').props.value).toBe('');
    fireEvent.changeText(screen.getByTestId('admin-sheet-phrase'), 'BAN');
    fireEvent.press(screen.getByTestId('admin-sheet-confirm'));
    await expect(done).resolves.toBe(true);
    act(() => jest.runOnlyPendingTimers());
    expect(screen.UNSAFE_getByType('Modal' as never).props.visible).toBe(false);
  });
});

describe('AdminSheetProvider choose', () => {
  it('shows every option and Cancel, past the three Android allows', async () => {
    const screen = setup();
    const options = ['all', 'open', 'in_progress', 'completed', 'archived', 'cancelled', 'cancellation_requested', 'deleted'];
    let result: Promise<string | null> | undefined;
    act(() => {
      result = screen.api().choose({
        title: 'Default bounty filter',
        options: options.map((value) => ({ value, label: value })),
      });
    });
    for (const value of options) expect(screen.getByText(value)).toBeTruthy();
    expect(screen.getByTestId('admin-sheet-cancel')).toBeTruthy();
    fireEvent.press(screen.getByText('deleted'));
    await expect(result).resolves.toBe('deleted');
  });

  it('resolves null on Cancel', async () => {
    const screen = setup();
    let result: Promise<string | null> | undefined;
    act(() => {
      result = screen.api().choose({ title: 'Pick', options: [{ value: 'a', label: 'A' }] });
    });
    fireEvent.press(screen.getByTestId('admin-sheet-cancel'));
    await expect(result).resolves.toBeNull();
  });
});

describe('AdminSheetProvider notices', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('keeps an error on the page until it is dismissed', () => {
    const screen = setup();
    act(() => screen.api().notify({ tone: 'error', title: 'Reversal failed', message: 'Stripe said no' }));
    act(() => jest.advanceTimersByTime(60_000));
    expect(screen.getByText('Reversal failed')).toBeTruthy();
    expect(screen.getByText('Stripe said no')).toBeTruthy();
    fireEvent.press(screen.getByTestId('admin-notice-dismiss'));
    expect(screen.queryByText('Reversal failed')).toBeNull();
  });

  it('clears a success notice by itself', () => {
    const screen = setup();
    act(() => screen.api().notify({ tone: 'success', title: 'Block removed' }));
    expect(screen.getByText('Block removed')).toBeTruthy();
    act(() => jest.advanceTimersByTime(6_000));
    expect(screen.queryByText('Block removed')).toBeNull();
  });

  it('clears on navigation, except a notice kept for the next screen', () => {
    const ref: { api: AdminSheetApi | null } = { api: null };
    function Probe() {
      ref.api = useAdminSheet();
      return null;
    }
    const tree = (route: string) => (
      <AdminSheetProvider routeKey={route}>
        <Probe />
      </AdminSheetProvider>
    );
    const screen = render(tree('/admin/a'));
    act(() => ref.api!.notify({ tone: 'error', title: 'Stale error' }));
    screen.rerender(tree('/admin/b'));
    expect(screen.queryByText('Stale error')).toBeNull();

    act(() => ref.api!.notify({ tone: 'warning', title: 'Removed, warning failed', keepOnNavigate: true }));
    screen.rerender(tree('/admin/c'));
    expect(screen.getByText('Removed, warning failed')).toBeTruthy();
    screen.rerender(tree('/admin/d'));
    expect(screen.queryByText('Removed, warning failed')).toBeNull();
  });
});

describe('useAdminSheet outside the provider', () => {
  it('throws instead of silently cancelling every action', () => {
    function Bare() {
      useAdminSheet();
      return null;
    }
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<Bare />)).toThrow(/AdminSheetProvider/);
  });
});

describe('admin source', () => {
  // Acceptance for FIN-10 / UX-04: no React Native Alert anywhere in the admin.
  it('has no Alert.alert left under app/admin or components/admin', () => {
    const root = path.resolve(__dirname, '../..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (/\.(tsx?|jsx?)$/.test(entry.name)) {
          const text = fs.readFileSync(path.join(root, rel), 'utf8');
          if (/\bAlert\s*\.\s*(alert|prompt)\s*\(/.test(text)) offenders.push(rel);
        }
      }
    };
    walk('app/admin');
    walk('components/admin');
    expect(offenders).toEqual([]);
  });
});
