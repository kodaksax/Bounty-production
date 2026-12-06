/**
 * Placeholder names: the stored stand-ins (bounties.username defaults to
 * '@user_unknown') that must never be shown as a name. Pure and dependency-
 * free, so rule code bundled for the website (scripts/build-web-app-rules.mjs)
 * can use it without pulling in the Supabase client.
 * lib/services/public-names.ts re-exports both functions.
 */

/** Stored stand-ins for a name nobody looked up: never shown as a name. */
export function isPlaceholderName(name: string | null | undefined): boolean {
  const n = name?.trim().toLowerCase() ?? '';
  return n === '' || n === 'unknown' || n === 'user_unknown' || n.startsWith('@user_');
}

/** A usable name, or null when the value is a placeholder. */
export function usableName(name: string | null | undefined): string | null {
  return isPlaceholderName(name) ? null : name!.trim();
}
