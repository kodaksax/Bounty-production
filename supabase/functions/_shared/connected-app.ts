// Tokens issued to connected apps (AI assistants that a person signed in
// through Supabase Auth's OAuth 2.1 server) can't move money.
//
// Supabase gives such an app an ordinary user access token with one extra
// claim, client_id. Bounty's rule is that an agent never moves money on its
// own: hiring, paying, releasing, refunding and withdrawing are done by the
// person in the Bounty app or at bountyfinder.net. So every edge function that
// can charge, hold or pay out calls refuseConnectedApp() before anything else,
// and the Data API refuses app-token writes in a pre-request check
// (migration 20270102100000_connected_app_tokens_read_only.sql).
//
// The claim is read without verifying the signature, which is safe for a
// refusal: a forged token carrying client_id is refused here, and one without
// it still has to pass each function's own auth.getUser() check.
//
// Pure apart from Response, so it is unit-tested from Jest
// (__tests__/unit/connected-app-guard.test.ts).

export const CONNECTED_APP_ERROR_CODE = 'connected_app_not_allowed'

/** The client_id of the app a Bearer token was issued to, or null. */
export function connectedAppClientId(authorization: string | null | undefined): string | null {
  const header = String(authorization ?? '')
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return null
  const parts = match[1].trim().split('.')
  if (parts.length !== 3) return null
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '==='.slice((b64.length + 3) % 4)
    const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))))
    const id = typeof claims?.client_id === 'string' ? claims.client_id.trim() : ''
    return id ? id.slice(0, 128) : null
  } catch {
    return null
  }
}

/**
 * A 403 for a connected app's token, or null when the caller may go on.
 * `headers` should be the function's CORS headers so the browser can read it.
 */
export function refuseConnectedApp(req: Request, headers: Record<string, string> = {}): Response | null {
  const clientId = connectedAppClientId(req.headers.get('Authorization'))
  if (!clientId) return null
  console.warn('[connected-app] refused a money call from a connected app', { path: new URL(req.url).pathname })
  return new Response(
    JSON.stringify({
      error: 'Apps connected to your Bounty account can’t do this. Open Bounty to finish it.',
      code: CONNECTED_APP_ERROR_CODE,
    }),
    { status: 403, headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
  )
}
