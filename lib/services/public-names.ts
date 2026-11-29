/**
 * The names other people see for a person, read from `public_profiles` (the
 * curated view every signed-in user may read; the `profiles` table's RLS
 * only returns the caller's own row).
 *
 * Why not `bounties.username`: it is a copy taken when the job was created,
 * and the column defaults to '@user_unknown'. Any job inserted without a
 * name kept that placeholder (staging 2026-11-28: 99 of 192 jobs). A
 * profile trigger only repairs it when the profile is inserted or renamed.
 * Helpers saw "Tell @user_unknown it's done" (Whole-Job Test E2E-13).
 */
import { supabase } from '../supabase';

/** Stored stand-ins for a name nobody looked up: never shown as a name. */
export function isPlaceholderName(name: string | null | undefined): boolean {
  const n = name?.trim().toLowerCase() ?? '';
  return n === '' || n === 'unknown' || n === 'user_unknown' || n.startsWith('@user_');
}

/** A usable name, or null when the value is a placeholder. */
export function usableName(name: string | null | undefined): string | null {
  return isPlaceholderName(name) ? null : name!.trim();
}

export interface PublicPerson {
  /** Null when the profile has only a placeholder name. */
  name: string | null;
  avatar: string | null;
}

/**
 * Public name and avatar by user id; ids with no public profile are absent.
 * Throws when the read fails, so callers can tell "no name" from "couldn't
 * look it up".
 */
export async function fetchPublicPeople(ids: readonly (string | null | undefined)[]): Promise<Map<string, PublicPerson>> {
  const unique = Array.from(new Set(ids.filter((id): id is string => !!id).map(String)));
  const people = new Map<string, PublicPerson>();
  if (unique.length === 0) return people;
  const { data, error } = await supabase.from('public_profiles').select('id, username, display_name, avatar').in('id', unique);
  if (error) throw error;
  for (const row of (data ?? []) as { id: string; username?: string | null; display_name?: string | null; avatar?: string | null }[]) {
    people.set(String(row.id), {
      name: usableName(row.username) ?? usableName(row.display_name),
      avatar: row.avatar?.trim() || null,
    });
  }
  return people;
}

/** Names by user id; ids with no public profile or only a placeholder are absent. Throws on a failed read. */
export async function fetchPublicNames(ids: readonly (string | null | undefined)[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const [id, person] of await fetchPublicPeople(ids)) if (person.name) names.set(id, person.name);
  return names;
}
