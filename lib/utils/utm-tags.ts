export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign'] as const;
type UtmKey = (typeof UTM_KEYS)[number];

/**
 * The UTM tags in a link's query, for analytics. Only the three the app sets on
 * shared links, only plain short values: a link is written by whoever sends it.
 */
export function utmTags(
  query: Record<string, unknown> | null | undefined
): Partial<Record<UtmKey, string>> {
  const tags: Partial<Record<UtmKey, string>> = {};
  for (const key of UTM_KEYS) {
    const value = query?.[key];
    if (typeof value === 'string' && /^[\w.-]{1,64}$/.test(value)) tags[key] = value;
  }
  return tags;
}
