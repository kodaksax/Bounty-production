// Supabase Edge Function: auth
// Handles auth management routes previously served by the Node/Express server.
// Routes:
//   POST /auth/register  — public, creates a new user account
//   GET    /auth/delete-account — what has to be settled before deleting
//   DELETE /auth/delete-account

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  describeDeletionBlock,
  readDeletionCheck,
  type DeletionCheck,
} from '../_shared/account-deletion.ts';
import { registerThrottledBy } from '../_shared/register-throttle.ts';

/** Same as PASSWORD_REQUIREMENTS.minLength in lib/utils/password-validation.ts. */
const MIN_PASSWORD_LENGTH = 8;

/**
 * When on, /auth/register answers the same for an email that already has an
 * account as for a new one (#1177). Off until app builds that understand that
 * answer are in people's hands: older builds would say "Your account is ready"
 * to someone who already had one, instead of offering the sign-in code.
 */
const UNIFORM_REGISTER_RESPONSE = Deno.env.get('REGISTER_UNIFORM_RESPONSE_ENABLED') === 'true';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  const url = new URL(req.url);
  // Derive the sub-path after the function name (/auth) regardless of whether
  // Supabase prefixes the pathname with /functions/v1 or not.
  // e.g. "/functions/v1/auth/register" → "/register"
  //      "/auth/register"               → "/register"
  const authIdx = url.pathname.lastIndexOf('/auth');
  const subPath = authIdx !== -1 ? url.pathname.slice(authIdx + 5) || '/' : '/';

  console.log('[auth] incoming', { method: req.method, pathname: url.pathname, subPath });

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    console.error('[auth] Missing env vars: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
    return jsonResponse({ error: 'Server configuration error' }, 500);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // ──────────────────────────────────────────
  // POST /auth/register — public (no auth required)
  // ──────────────────────────────────────────
  if (req.method === 'POST' && subPath === '/register') {
    try {
      // req.json() may resolve to null/undefined (not reject) when the body
      // is empty or the JSON literal is "null". Guard against any non-object
      // return value so destructuring can never throw at this step.
      const rawBody = await req.json().catch(() => null);
      const body = (
        rawBody !== null && rawBody !== undefined && typeof rawBody === 'object' ? rawBody : {}
      ) as { email?: string; username?: string; password?: string; device_id?: unknown };
      const { email, username: rawUsername, password, device_id: deviceId } = body;

      if (!email || !password) {
        return jsonResponse({ error: 'email and password are required' }, 400);
      }

      const emailRegex = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
      if (!emailRegex.test(email)) return jsonResponse({ error: 'Invalid email' }, 400);
      // The app has always asked for 8 at sign-up (lib/utils/password-validation.ts);
      // a direct call could still create an account with 6 (#1177). Signing in
      // is unchanged, so an older 6-character password keeps working.
      if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
        return jsonResponse({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` }, 400);
      }

      const normalizedEmail = email.trim().toLowerCase();

      // Before the lookup below, which answers whether an address has an account.
      const throttledBy = await registerThrottledBy(supabase, req.headers.get('x-forwarded-for'), deviceId);
      if (throttledBy) {
        return jsonResponse(
          {
            error:
              throttledBy === 'device'
                ? 'Too many sign-ups from this device. Please try again in an hour.'
                : 'Too many sign-ups from this connection. Please try again in an hour, or use mobile data.',
            code: 'rate_limited',
          },
          429
        );
      }

      // Check for existing email
      const { data: existingEmail, error: emailCheckError } = await supabase
        .from('profiles')
        .select('id')
        .eq('email', normalizedEmail)
        .maybeSingle();
      if (emailCheckError) {
        console.error(
          '[auth/register] email lookup error:',
          emailCheckError.message,
          emailCheckError.code
        );
        return jsonResponse({ error: 'Unable to complete registration. Please try again.' }, 500);
      }
      const emailTaken = () =>
        UNIFORM_REGISTER_RESPONSE
          ? jsonResponse({ success: true, email: normalizedEmail }, 201)
          : jsonResponse({ error: 'Email already registered' }, 409);
      // The uniform answer waits until the username checks below have run, so
      // those answer the same for both kinds of email too.
      if (existingEmail && !UNIFORM_REGISTER_RESPONSE) return emailTaken();

      // Validate or auto-generate username.
      // The onboarding flow lets users choose their real username; the value set
      // here is a temporary placeholder used only until onboarding completes.
      // Usernames are case-insensitive and stored lowercase so that the pool
      // cannot be exhausted by case variants (Alice vs alice) of the same name.
      const providedUsername = typeof rawUsername === 'string' ? rawUsername.trim() : '';
      const hasProvidedUsername = providedUsername.length > 0;

      // Reject an explicitly-supplied username that doesn't meet format requirements.
      if (hasProvidedUsername && !/^[a-zA-Z0-9_]{3,24}$/.test(providedUsername)) {
        return jsonResponse({ error: 'Invalid username format' }, 400);
      }

      // Resolve a unique username: explicit (checked once) or auto-generated (up to 5 attempts).
      const MAX_ATTEMPTS = 5;
      let normalizedUsername = hasProvidedUsername ? providedUsername.toLowerCase() : '';
      let usernameIsUnique = false;
      // emailLocal is computed once outside the loop — it never changes between attempts.
      const emailLocal = normalizedEmail.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 14);

      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        if (!hasProvidedUsername) {
          // Auto-generate: base (≤14 chars) + '_' + crypto random suffix (up to 7 chars) ≤ 24 chars.
          const randomArr = new Uint32Array(1);
          crypto.getRandomValues(randomArr);
          const randomPart = randomArr[0].toString(36);
          normalizedUsername = `${emailLocal}_${randomPart}`.slice(0, 24).toLowerCase();
        }

        // Case-insensitive uniqueness check, the same rule as the client's live
        // check (public.is_username_available). Without ilike, `Alice` and
        // `alice` could both pass this check and only collide later at the DB
        // write. `_` is a valid username character but an ilike wildcard, so
        // it is escaped: unescaped, `jo_n` matched an existing `john` and was
        // refused here after the live check had said it was free.
        const { data: existingUser, error: usernameCheckError } = await supabase
          .from('profiles')
          .select('id')
          .ilike(
            'username',
            normalizedUsername
              .replace(/\\/g, '\\\\')
              .replace(/_/g, '\\_')
              .replace(/%/g, '\\%')
          )
          .limit(1)
          .maybeSingle();

        if (usernameCheckError) {
          console.error(
            '[auth/register] username lookup error:',
            usernameCheckError.message,
            usernameCheckError.code
          );
          return jsonResponse({ error: 'Unable to complete registration. Please try again.' }, 500);
        }

        if (!existingUser) {
          usernameIsUnique = true;
          break;
        }

        // Explicit username: conflict — no retries.
        if (hasProvidedUsername) {
          return jsonResponse({ error: 'Username already taken' }, 409);
        }
      }

      if (!usernameIsUnique) {
        console.error('[auth/register] failed to find unique username after', MAX_ATTEMPTS, 'attempts');
        return jsonResponse({ error: 'Unable to complete registration. Please try again.' }, 500);
      }

      if (existingEmail) return emailTaken();

      console.log('[auth/register] creating auth user', {
        email: normalizedEmail,
        username: normalizedUsername,
      });
      const { data, error } = await supabase.auth.admin.createUser({
        email: normalizedEmail,
        password,
        email_confirm: true,
        user_metadata: { username: normalizedUsername },
      });

      if (error) {
        console.error('[auth/register] supabase createUser error', {
          message: error.message,
          status: error.status,
          code: (error as any).code,
        });
        const msg = error.message?.toLowerCase() ?? '';
        const code = String((error as any).code ?? '');
        // GoTrue words this "has already been registered", so go by its code first.
        if (code === 'email_exists' || msg.includes('already registered') || msg.includes('already exists')) {
          return emailTaken();
        }
        // GoTrue's text goes to the log above, not to the app: only its
        // password-policy sentences are written for the person signing up.
        if (code === 'weak_password' || msg.startsWith('password')) {
          return jsonResponse({ error: error.message, code: 'weak_password' }, 400);
        }
        if (code === 'email_address_invalid' || code === 'validation_failed' || msg.includes('invalid email')) {
          return jsonResponse({ error: 'Enter a valid email address.', code: 'invalid_email' }, 400);
        }
        const status = typeof error.status === 'number' && error.status >= 500 ? 502 : 400;
        return jsonResponse(
          { error: "We couldn't create your account. Please try again.", code: code || 'create_user_failed' },
          status
        );
      }

      if (!data?.user?.id) {
        console.error(
          '[auth/register] no user id returned from supabase — data:',
          JSON.stringify(data)
        );
        return jsonResponse({ error: 'User creation failed' }, 500);
      }

      const userId = data.user.id;
      console.log('[auth/register] auth user created, upserting profile', { userId });
      const { error: profileError } = await supabase
        .from('profiles')
        .upsert(
          {
            id: userId,
            username: normalizedUsername,
            email: normalizedEmail,
            balance: 0,
            onboarding_completed: false,
          },
          { onConflict: 'id' }
        );

      if (profileError) {
        console.error('[auth/register] profile upsert error — rolling back auth user:', {
          message: profileError.message,
          code: profileError.code,
          details: profileError.details,
          hint: profileError.hint,
          userId,
        });
        // Clean up the partially-created auth user to avoid inconsistent state
        await supabase.auth.admin.deleteUser(userId).catch((e: unknown) => {
          console.error('[auth/register] failed to rollback auth user:', (e as Error).message);
        });
        return jsonResponse({ error: 'Failed to create user profile. Please try again.' }, 500);
      }

      console.log('[auth/register] success', { userId });
      return jsonResponse(
        UNIFORM_REGISTER_RESPONSE
          ? { success: true, email: normalizedEmail }
          : { success: true, userId, email: normalizedEmail, username: normalizedUsername },
        201
      );
    } catch (e: unknown) {
      const err = e as { message?: string };
      console.error('[auth/register] unexpected error:', err.message ?? e);
      const verbose = Deno.env.get('VERBOSE_ERRORS') === '1';
      return jsonResponse(
        {
          error: 'Registration failed. Please try again or contact support.',
          ...(verbose ? { details: String(err.message ?? e) } : {}),
        },
        500
      );
    }
  }

  // ──────────────────────────────────────────
  // GET    /auth/delete-account — what stands in the way; changes nothing
  // DELETE /auth/delete-account — both require auth
  // ──────────────────────────────────────────
  if ((req.method === 'DELETE' || req.method === 'GET') && subPath === '/delete-account') {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return jsonResponse({ error: 'Missing or invalid authorization header' }, 401);
    }
    const token = authHeader.substring(7);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);
    if (authError || !user) {
      return jsonResponse({ error: 'Invalid or expired token' }, 401);
    }
    const userId = user.id;

    // What has to be settled first. The delete trigger refuses for the same
    // reasons; asking here gives the person the list instead of an error.
    const check = async (): Promise<DeletionCheck | null> => {
      const { data, error } = await supabase.rpc('fn_account_deletion_blockers', { p_user_id: userId });
      if (error) console.error('[auth] deletion check failed:', error.message);
      return error ? null : readDeletionCheck(data);
    };
    const blocked = (found: DeletionCheck) =>
      jsonResponse(
        { success: false, error: 'account_has_open_items', message: describeDeletionBlock(found.reasons), ...found },
        409
      );

    const found = await check();
    if (!found) {
      // Not knowing is not the same as nothing being in the way.
      return jsonResponse(
        {
          success: false,
          error: 'deletion_check_failed',
          message: "We couldn't check whether you have a job or money on Bounty, so nothing was deleted. Please try again.",
        },
        503
      );
    }
    // The app asks before it shows the confirmation.
    if (req.method === 'GET') return jsonResponse({ can_delete: found.reasons.length === 0, ...found });

    console.log(`[auth] Received deletion request for user ${userId}`);
    if (found.reasons.length > 0) {
      console.log('[auth] deletion refused', { userId, reasons: found.reasons.map((r) => r.code) });
      return blocked(found);
    }

    try {
      // Step 1: Nullify conversations.created_by to avoid FK restriction
      try {
        const { error: convErr } = await supabase
          .from('conversations')
          .update({ created_by: null })
          .eq('created_by', userId);
        if (convErr) {
          console.warn('[auth] conversations pre-cleanup error (continuing):', convErr.message);
        }
      } catch (e: unknown) {
        console.warn('[auth] conversations pre-cleanup threw (continuing):', (e as Error).message);
      }

      // Step 2: Delete the auth user. The profile goes with it in the same
      // transaction, so either the whole account is gone or none of it is.
      // A failure here used to fall back to deleting only the profile and
      // still answer success, which left someone able to sign in to an
      // account with nothing in it.
      const { error: adminError } = await supabase.auth.admin.deleteUser(userId);
      if (adminError) {
        console.error(`[auth] admin.deleteUser failed for ${userId}; the account is still there:`, adminError.message);
        // Something may have changed since the check (they were just hired).
        const now = await check();
        if (now && now.reasons.length > 0) return blocked(now);
        return jsonResponse(
          {
            success: false,
            error: 'deletion_failed',
            message: "We couldn't delete your account, so it is still there. Please try again or contact support.",
          },
          500
        );
      }

      console.log(`[auth] Deletion flow complete for user ${userId}`);
      return jsonResponse({ success: true, message: 'Account deletion completed successfully.' });
    } catch (error: unknown) {
      const err = error as { message?: string };
      console.error('[auth] Unexpected error:', err);
      return jsonResponse(
        { success: false, message: "We couldn't delete your account. Please try again or contact support." },
        500
      );
    }
  }

  return jsonResponse({ error: 'Not found' }, 404);
});
