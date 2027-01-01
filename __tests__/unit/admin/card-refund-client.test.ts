import * as fs from 'fs';
import * as path from 'path';
import { describeCardRefund, fetchRefundableToCard, returnToCard } from '../../../lib/admin/cardRefundClient';
import { adminCardRefundRefusal } from '../../../supabase/functions/_shared/wallet-balances';

jest.mock('../../../lib/config', () => ({ config: { supabase: { anonKey: 'anon' } } }));
jest.mock('../../../lib/config/api', () => ({ FINANCIAL_API_BASE_URL: 'https://x.test/functions/v1' }));
jest.mock('../../../lib/supabase', () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } } }) } },
}));

const reply = (status: number, body: unknown) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const fetchMock = jest.fn();
const realFetch = global.fetch;
beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterAll(() => {
  global.fetch = realFetch;
});

describe('return to card client', () => {
  it('asks for one named user, amount and reason', async () => {
    fetchMock.mockResolvedValue(reply(200, { refundedAmount: 50 }));
    await expect(returnToCard('u1', 50, 'asked')).resolves.toEqual({
      refundedAmount: 50, pendingAmount: 0, failedAmount: 0, supportAmount: 0,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://x.test/functions/v1/wallet/admin/refund-to-card');
    expect(JSON.parse(init.body)).toEqual({ userId: 'u1', amount: 50, reason: 'asked' });
  });

  it("shows the server's reason, and never calls a lost reply a failure", async () => {
    fetchMock.mockResolvedValueOnce(reply(409, { error: 'The unspent amount has changed.' }));
    await expect(returnToCard('u1', 50, 'asked')).rejects.toThrow('The unspent amount has changed.');
    fetchMock.mockRejectedValueOnce(new Error('network'));
    await expect(returnToCard('u1', 50, 'asked')).rejects.toThrow(/couldn't confirm.*before trying again/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('an unreadable amount is an error, not $0', async () => {
    fetchMock.mockResolvedValue(reply(200, {}));
    await expect(fetchRefundableToCard('u1')).rejects.toThrow("Couldn't read");
  });

  it('says what was sent, what waits, what was refused and what is too old', () => {
    const none = { refundedAmount: 0, pendingAmount: 0, failedAmount: 0, supportAmount: 0 };
    expect(describeCardRefund({ ...none, refundedAmount: 20 })).toMatchObject({ tone: 'success', title: 'Money returned to card' });
    const mixed = describeCardRefund({ refundedAmount: 20, pendingAmount: 5, failedAmount: 3, supportAmount: 10 });
    expect(mixed.tone).toBe('warning');
    expect(mixed.message).toMatch(/\$20\.00.*\$5\.00.*\$3\.00.*\$10\.00/);
    expect(describeCardRefund({ ...none, supportAmount: 10 }).title).toBe('Nothing was returned');
    expect(describeCardRefund({ ...none, pendingAmount: 10 }).title).toBe('Waiting for Stripe');
  });
});

describe('admin refund route', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../../supabase/functions/wallet/index.ts'), 'utf8');
  const block = src.slice(src.indexOf("const adminCardRefund ="), src.indexOf("subPath === '/transactions'"));

  it('checks the admin before reserving money or calling Stripe', () => {
    const gate = block.indexOf('await requireAdmin(');
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(block.indexOf("rpc('admin_begin_wallet_card_refund'"));
    expect(gate).toBeLessThan(block.indexOf('stripe.refunds.create('));
  });

  it('refuses in words, and only for real refusals', () => {
    expect(adminCardRefundRefusal({ code: 'PGRST202', message: 'no function' })?.status).toBe(503);
    expect(adminCardRefundRefusal({ message: 'refund_exceeds_unspent: requested 50' })?.code).toBe('refund_exceeds_unspent');
    expect(adminCardRefundRefusal({ message: 'account_not_active: x' })?.status).toBe(409);
    expect(adminCardRefundRefusal({ message: 'Balance is frozen for profile x' })?.code).toBe('balance_frozen');
    expect(adminCardRefundRefusal({ message: 'deadlock detected' })).toBeNull();
  });
});
