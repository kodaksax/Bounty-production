import fs from 'fs';
import path from 'path';
import { listAllPages, mapWithConcurrency } from '../../supabase/functions/_shared/bounded-reads';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('mapWithConcurrency (#1231)', () => {
  it('never runs more than the limit at once, and keeps the order of the items', async () => {
    let running = 0;
    let most = 0;
    const out = await mapWithConcurrency([5, 1, 4, 2, 3, 0], 2, async (n) => {
      running++;
      most = Math.max(most, running);
      await wait(n);
      running--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 0]);
    expect(most).toBe(2);
  });

  it('handles no items, and fewer items than the limit', async () => {
    const fn = jest.fn(async (n: number) => n);
    await expect(mapWithConcurrency([], 5, fn)).resolves.toEqual([]);
    expect(fn).not.toHaveBeenCalled();
    await expect(mapWithConcurrency([7], 5, fn)).resolves.toEqual([7]);
  });
});

describe('listAllPages (#1231)', () => {
  /** A Stripe-like list of `total` objects, `size` a page. */
  const stripeList = (total: number, size: number) => {
    const all = Array.from({ length: total }, (_, i) => ({ id: `po_${i}` }));
    return jest.fn(async ({ starting_after }: { starting_after?: string }) => {
      const from = starting_after ? all.findIndex((o) => o.id === starting_after) + 1 : 0;
      return { data: all.slice(from, from + size), has_more: from + size < total };
    });
  };

  it('reads past the first page, each object once', async () => {
    const fetchPage = stripeList(250, 100);
    const { data, truncated } = await listAllPages(fetchPage);
    expect(new Set(data.map((o) => o.id)).size).toBe(250);
    expect(data).toHaveLength(250);
    expect(truncated).toBe(false);
    expect(fetchPage.mock.calls.map(([page]) => page)).toEqual([
      {},
      { starting_after: 'po_99' },
      { starting_after: 'po_199' },
    ]);
  });

  it('asks once when everything fits on a page', async () => {
    const fetchPage = stripeList(100, 100);
    await expect(listAllPages(fetchPage)).resolves.toMatchObject({ truncated: false });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('says so when it stops before the end', async () => {
    const { data, truncated } = await listAllPages(stripeList(250, 100), 2);
    expect(data).toHaveLength(200);
    expect(truncated).toBe(true);
  });

  it('lets a failed page fail the read, rather than returning part of the list', async () => {
    const fetchPage = jest
      .fn()
      .mockResolvedValueOnce({ data: [{ id: 'po_0' }], has_more: true })
      .mockRejectedValueOnce(new Error('rate limited'));
    await expect(listAllPages(fetchPage)).rejects.toThrow('rate limited');
  });
});

describe('the reconciliation runs use them', () => {
  const read = (fn: string) =>
    fs.readFileSync(path.join(__dirname, '../../supabase/functions', fn, 'index.ts'), 'utf8');

  it('reconciliation pages through payouts and transfers and reports a cut-off list', () => {
    const src = read('reconciliation');
    expect(src).toMatch(/listAllPages<Stripe\.Payout>\([\s\S]{0,60}stripe\.payouts\.list\(/);
    expect(src).toMatch(/listAllPages<Stripe\.Transfer>\([\s\S]{0,60}stripe\.transfers\.list\(/);
    expect(src).toContain("stage: 'stripe_list_truncated'");
  });

  it('the balance sync never runs repairs inside the concurrent step', () => {
    const src = read('admin-withdrawals');
    const start = src.indexOf('const compareErrors = await mapWithConcurrency(');
    const concurrent = src.slice(start, src.indexOf('for (const [index, p] of accounts.entries())', start));
    expect(start).toBeGreaterThan(-1);
    expect(concurrent).toContain('compareConnectAccountBalance(');
    expect(concurrent).not.toContain('attemptRecoverableRepair(');
  });
});
