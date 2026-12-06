/**
 * Was a database call's outcome lost in transit?
 *
 * supabase-js never throws for a failed call; it returns `{ error }`. An error
 * that carries a SQLSTATE (e.g. '23505', 'P0002', '57014') or a PostgREST code
 * ('PGRST202') means the database answered and the call's transaction did not
 * commit. An error with no such code is a transport failure (network error,
 * gateway timeout, non-JSON 5xx): the call may have committed, so a caller must
 * neither undo its work nor report a definite failure. Verify instead.
 *
 * No imports, so jest can exercise it directly.
 */
export function rpcOutcomeUnknown(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  return !/^([0-9A-Z]{5}|PGRST\d+)$/.test(code);
}
