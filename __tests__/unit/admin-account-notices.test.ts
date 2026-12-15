// COM-01: a warning or a suspension must tell the user, and the admin UI may
// only say "sent" when both the record and the notice were written.
//
// 11 warnings were once recorded with 0 account_warning notifications ever
// created, while the screen said "Warning sent"; suspend and ban sent nothing.

const rpc = jest.fn();
const from = jest.fn();
const getSession = jest.fn();
const invoke = jest.fn();

jest.mock('../../lib/supabase', () => ({
  supabase: {
    rpc: (...args: unknown[]) => rpc(...args),
    from: (...args: unknown[]) => from(...args),
    functions: { invoke: (...args: unknown[]) => invoke(...args) },
    auth: { getSession: (...args: unknown[]) => getSession(...args) },
  },
  isSupabaseConfigured: true,
}));

import { adminDataClient } from '../../lib/admin/adminDataClient';

const adminSession = {
  data: { session: { user: { id: 'admin-1', app_metadata: { role: 'admin' } } } },
};

function insertResult(result: { data: unknown; error: { message: string } | null }) {
  const single = jest.fn().mockResolvedValue(result);
  const select = jest.fn().mockReturnValue({ single });
  const insert = jest.fn().mockReturnValue({ select });
  from.mockReturnValue({ insert });
  return insert;
}

beforeEach(() => {
  rpc.mockReset();
  from.mockReset();
  getSession.mockReset();
  invoke.mockReset();
  getSession.mockResolvedValue(adminSession);
});

describe('sendWarning notifies the user', () => {
  const params = {
    userId: 'user-9',
    bountyId: 'b-1',
    violationType: 'spam' as const,
    message: 'Your account has received a warning for: Spam.',
  };

  test('records the warning, then sends an account_warning notification', async () => {
    const insert = insertResult({ data: { id: 'w1' }, error: null });
    rpc.mockResolvedValue({ data: null, error: null });

    const result = await adminDataClient.sendWarning(params);

    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'user-9', violation_type: 'spam' })
    );
    expect(rpc).toHaveBeenCalledWith(
      'send_system_notification',
      expect.objectContaining({
        p_user_id: 'user-9',
        p_type: 'account_warning',
        p_body: params.message,
        // warningId ties the notice to its warning for the user page.
        p_data: expect.objectContaining({ violationType: 'spam', bountyId: 'b-1', warningId: 'w1' }),
      })
    );
    expect(result).toEqual({ notified: true });
  });

  test('NEGATIVE: record saved but the notice failed -> notified:false, not a throw, with the reason', async () => {
    insertResult({ data: { id: 'w1' }, error: null });
    rpc.mockResolvedValue({ data: null, error: { message: 'Unsupported notification type' } });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await adminDataClient.sendWarning(params);

    expect(result.notified).toBe(false);
    expect(result.notifyError).toBe('Unsupported notification type');
    consoleError.mockRestore();
  });

  test('NEGATIVE: a notification call that throws is also notified:false', async () => {
    insertResult({ data: { id: 'w1' }, error: null });
    rpc.mockRejectedValue(new Error('network down'));
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await adminDataClient.sendWarning(params);

    expect(result).toEqual({ notified: false, notifyError: 'network down' });
    consoleError.mockRestore();
  });

  test('NEGATIVE: the record failing throws and never sends a notice for a warning that does not exist', async () => {
    insertResult({ data: null, error: { message: 'new row violates row-level security policy' } });

    await expect(adminDataClient.sendWarning(params)).rejects.toThrow('row-level security');
    expect(rpc).not.toHaveBeenCalled();
  });

  test('NEGATIVE: a non-admin session is rejected before any write or notice', async () => {
    getSession.mockResolvedValue({
      data: { session: { user: { id: 'u', app_metadata: {} } } },
    });

    await expect(adminDataClient.sendWarning(params)).rejects.toThrow('Insufficient privileges');
    expect(from).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('updateUserStatus notifies the user on suspend, ban and restore', () => {
  test.each([
    ['suspended', 'suspended'],
    ['banned', 'closed'],
  ] as const)('%s: changes the status, then sends account_restricted', async (status, word) => {
    invoke.mockResolvedValue({ data: { id: 'user-9', status, actionLogId: 'log-1' }, error: null });
    rpc.mockResolvedValue({ data: null, error: null });

    const result = await adminDataClient.updateUserStatus('user-9', status, 'Spam');

    expect(invoke).toHaveBeenCalledWith('admin-profiles', {
      body: { action: 'updateStatus', id: 'user-9', status, reason: 'Spam' },
    });
    expect(rpc).toHaveBeenCalledWith(
      'send_system_notification',
      expect.objectContaining({
        p_user_id: 'user-9',
        p_type: 'account_restricted',
        p_title: expect.stringContaining(word),
        // noticeRef = the admin_action_log row, so the user page can show delivery.
        p_data: { accountStatus: status, noticeRef: 'log-1' },
      })
    );
    expect(result).toEqual({ notified: true });
  });

  test('a suspension notice says it lasts until the team reviews it (suspensions do not expire)', async () => {
    invoke.mockResolvedValue({ data: { id: 'user-9', status: 'suspended' }, error: null });
    rpc.mockResolvedValue({ data: null, error: null });

    await adminDataClient.updateUserStatus('user-9', 'suspended', 'Spam');

    const body = rpc.mock.calls[0][1].p_body as string;
    expect(body).toContain('until our team reviews it');
    expect(body).not.toMatch(/\d+\s*days?/);
  });

  test('the user-facing notice never carries the admin reason', async () => {
    invoke.mockResolvedValue({ data: { id: 'user-9', status: 'suspended' }, error: null });
    rpc.mockResolvedValue({ data: null, error: null });

    await adminDataClient.updateUserStatus('user-9', 'suspended', 'Suspected fraud ring #44');

    expect(JSON.stringify(rpc.mock.calls[0][1])).not.toContain('fraud ring');
  });

  test('restoring an account sends account_restored (allowed since 20261211140200)', async () => {
    invoke.mockResolvedValue({ data: { id: 'user-9', status: 'active', actionLogId: 'log-2' }, error: null });
    rpc.mockResolvedValue({ data: null, error: null });

    const result = await adminDataClient.updateUserStatus('user-9', 'active', 'Appeal accepted');

    expect(rpc).toHaveBeenCalledWith(
      'send_system_notification',
      expect.objectContaining({
        p_user_id: 'user-9',
        p_type: 'account_restored',
        p_title: 'Your account is active again',
        p_data: { accountStatus: 'active', noticeRef: 'log-2' },
      })
    );
    expect(JSON.stringify(rpc.mock.calls[0][1])).not.toContain('Appeal accepted');
    expect(result).toEqual({ notified: true });
  });

  test('NEGATIVE: status saved but the notice failed -> notified:false with reason', async () => {
    invoke.mockResolvedValue({ data: { id: 'user-9', status: 'banned' }, error: null });
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await adminDataClient.updateUserStatus('user-9', 'banned', 'Spam');

    expect(result).toEqual({ notified: false, notifyError: 'boom' });
    consoleError.mockRestore();
  });

  test('NEGATIVE: the status change failing throws and sends no notice', async () => {
    invoke.mockResolvedValue({ data: { error: 'You cannot change your own account status' }, error: null });

    await expect(adminDataClient.updateUserStatus('admin-1', 'suspended', 'x')).rejects.toThrow(
      'cannot change your own'
    );
    expect(rpc).not.toHaveBeenCalled();
  });
});
