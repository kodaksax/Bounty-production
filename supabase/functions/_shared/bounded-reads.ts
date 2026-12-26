/**
 * Reading Stripe for many accounts in one run (#1231).
 *
 * The hourly reconciliation runs asked about one account at a time, and took
 * only the first 100 payouts or transfers of each. The run time grew with
 * every account, and an account with more than 100 was half checked without
 * anyone being told.
 */

/** Accounts read at once. Well under Stripe's per-second read limit. */
export const STRIPE_READ_CONCURRENCY = 5;

/** 100 objects a page, so 2,000 per account and window. */
export const MAX_LIST_PAGES = 20;

/**
 * Runs `fn` over `items`, at most `limit` at a time. Results keep the order of
 * `items`. If one call throws, this rejects, so `fn` handles its own errors.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Every object of a Stripe list, page by page. `truncated` says there was more
 * after `maxPages`, so the caller can report it instead of passing a partial
 * list off as a full one.
 */
export async function listAllPages<T extends { id: string }>(
  fetchPage: (page: { starting_after?: string }) => Promise<{ data: T[]; has_more: boolean }>,
  maxPages: number = MAX_LIST_PAGES
): Promise<{ data: T[]; truncated: boolean }> {
  const data: T[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetchPage(startingAfter ? { starting_after: startingAfter } : {});
    data.push(...result.data);
    if (!result.has_more || result.data.length === 0) return { data, truncated: false };
    startingAfter = result.data[result.data.length - 1].id;
  }
  return { data, truncated: true };
}
