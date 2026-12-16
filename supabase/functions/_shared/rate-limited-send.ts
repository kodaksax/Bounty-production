// Sending to a provider that limits how fast it will listen.
//
// Resend answers 429 when asked more than a couple of times a second. Every
// caller counted that as a failed email, so a notice to several people lost
// whichever ones came too quickly. A 429 is refused before anything is sent:
// waiting and asking again is safe, unlike a timeout or a 5xx.
//
// Pure and dependency-free so it is unit-tested directly
// (__tests__/unit/rate-limited-send.test.ts).

const TRIES = 5
const LONGEST_WAIT_MS = 5_000

/** How long the provider asked us to wait, or a little longer each time. */
export function waitBeforeRetry(retryAfter: string | null, attempt: number): number {
  const seconds = Number(retryAfter)
  const asked = retryAfter && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1_000 * attempt
  return Math.min(asked, LONGEST_WAIT_MS)
}

/** fetch, asking again while the answer is 429. Any other answer is returned as is. */
export async function fetchWhenAllowed(
  url: string,
  init: RequestInit,
  deps: { fetcher?: typeof fetch; sleep?: (ms: number) => Promise<void>; jitter?: () => number } = {},
): Promise<Response> {
  const fetcher = deps.fetcher ?? fetch
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const jitter = deps.jitter ?? Math.random
  for (let attempt = 1; ; attempt++) {
    const response = await fetcher(url, init)
    if (response.status !== 429 || attempt === TRIES) return response
    // Read and dropped, so the connection can be reused.
    await response.text().catch(() => '')
    // Spread out, so callers refused together don't come back together.
    await sleep(waitBeforeRetry(response.headers.get('retry-after'), attempt) + Math.round(jitter() * 500))
  }
}

/** Runs `work` for every item, `atOnce` at a time. `work` handles its own errors. */
export async function eachOf<T>(items: readonly T[], atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const takeTurns = async () => {
    while (next < items.length) await work(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, takeTurns))
}
