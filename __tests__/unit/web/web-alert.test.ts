/**
 * #1245: react-native-web's Alert.alert is a no-op, so on web a take-down's
 * "Job taken down" alert (whose OK navigates back) showed nothing and left the
 * poster on the job. The web build now maps alerts onto browser dialogs.
 */
import { installWebAlert } from '../../../lib/web/install-web-alert';
import { webAlert } from '../../../lib/web/web-alert';

function dialogs(confirmAnswer = true) {
  return { alert: jest.fn(), confirm: jest.fn(() => confirmAnswer) };
}

describe('webAlert', () => {
  it('shows title and message, then runs the only button (the take-down case)', () => {
    const d = dialogs();
    const goBack = jest.fn();
    webAlert(d, 'Job taken down', 'Nobody was charged.', [{ text: 'OK', onPress: goBack }]);
    expect(d.alert).toHaveBeenCalledWith('Job taken down\n\nNobody was charged.');
    expect(goBack).toHaveBeenCalledTimes(1);
    expect(d.confirm).not.toHaveBeenCalled();
  });

  it('with no buttons, just shows the message', () => {
    const d = dialogs();
    webAlert(d, "Can't take this job down right now", 'Check your connection.');
    expect(d.alert).toHaveBeenCalledWith("Can't take this job down right now\n\nCheck your connection.");
  });

  it('action + cancel: OK runs the action, not the cancel', () => {
    const d = dialogs(true);
    const del = jest.fn();
    const keep = jest.fn();
    webAlert(d, 'Delete?', null, [
      { text: 'Keep', style: 'cancel', onPress: keep },
      { text: 'Delete', style: 'destructive', onPress: del },
    ]);
    expect(d.confirm).toHaveBeenCalledWith('Delete?');
    expect(del).toHaveBeenCalledTimes(1);
    expect(keep).not.toHaveBeenCalled();
  });

  it('action + cancel: Cancel runs the cancel handler only', () => {
    const d = dialogs(false);
    const del = jest.fn();
    const keep = jest.fn();
    webAlert(d, 'Delete?', null, [
      { text: 'Delete', style: 'destructive', onPress: del },
      { text: 'Keep', style: 'cancel', onPress: keep },
    ]);
    expect(del).not.toHaveBeenCalled();
    expect(keep).toHaveBeenCalledTimes(1);
  });

  it('two buttons without a cancel style: the first is the way out', () => {
    const d = dialogs(false);
    const notNow = jest.fn();
    const open = jest.fn();
    webAlert(d, 'Turn on notifications?', '', [
      { text: 'Not now', onPress: notNow },
      { text: 'Open settings', onPress: open },
    ]);
    expect(notNow).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
  });

  it('three or more choices: shows them and picks nothing but the cancel', () => {
    const d = dialogs(true);
    const a = jest.fn();
    const b = jest.fn();
    const cancel = jest.fn();
    webAlert(d, 'Report', 'Why?', [
      { text: 'Spam', onPress: a },
      { text: 'Scam', onPress: b },
      { text: 'Cancel', style: 'cancel', onPress: cancel },
    ]);
    expect(d.confirm).not.toHaveBeenCalled();
    expect(d.alert.mock.calls[0][0]).toContain('Spam / Scam / Cancel');
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('a throwing handler does not escape', () => {
    const d = dialogs();
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() =>
      webAlert(d, 'Done', null, [{ text: 'OK', onPress: () => { throw new Error('boom'); } }])
    ).not.toThrow();
    spy.mockRestore();
  });

  it('without browser dialogs (no window), still runs the single button', () => {
    const ok = jest.fn();
    webAlert(undefined, 'Done', null, [{ text: 'OK', onPress: ok }]);
    expect(ok).toHaveBeenCalledTimes(1);
  });
});

describe('installWebAlert', () => {
  it('replaces Alert.alert on web only', () => {
    const d = dialogs();
    const target = { alert: jest.fn() };
    const original = target.alert;
    expect(installWebAlert('ios', target, () => d)).toBe(false);
    expect(installWebAlert('android', target, () => d)).toBe(false);
    expect(target.alert).toBe(original);

    expect(installWebAlert('web', target, () => d)).toBe(true);
    const ok = jest.fn();
    target.alert('Job taken down', 'Gone.', [{ text: 'OK', onPress: ok }]);
    expect(original).not.toHaveBeenCalled();
    expect(d.alert).toHaveBeenCalledWith('Job taken down\n\nGone.');
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('is imported first by the root layout', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const src: string = require('fs').readFileSync(require('path').join(__dirname, '../../../app/_layout.tsx'), 'utf8');
    const imports = src.split('\n').filter(l => /^import /.test(l));
    expect(imports.slice(0, 2)).toContain("import '../lib/web/install-web-alert';");
  });
});
