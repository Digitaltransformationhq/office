import { Hono } from "npm:hono";
import { cors } from "npm:hono/cors";
import { logger } from "npm:hono/logger";
import { createClient } from "npm:@supabase/supabase-js@2";
import * as kvStore from "./kv_store.tsx";
import { carryForwardDiscontinuedFilings, gstClientVisibleInYear, gstFinancialYearMonths } from './gstLifecycle.ts';

const app = new Hono();

// Create Supabase client
const supabase = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
);

// Every row of a query, however many there are.
//
// PostgREST returns at most 1000 rows per request and says nothing when it stops
// there, so a plain select on a table past that size quietly drops the rest: the
// client master read 1000 when there were 1264. This fetches page by page until
// a short page comes back. The query must be ordered on something unique (add
// `id` as the last order) or rows can repeat or go missing across pages.
const PAGE_SIZE = 1000;
async function selectAll<T = any>(build: () => any): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build().range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
}

// Web Push (VAPID) — keys provided via environment variables
const VAPID_PUBLIC = Deno.env.get('VAPID_PUBLIC_KEY') ?? '';
const VAPID_PRIVATE = Deno.env.get('VAPID_PRIVATE_KEY') ?? '';
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT') ?? 'mailto:brijesh@kapsca.in';

// Lazy-load web-push so a load failure can never break the rest of the API.
let _webpush: any = null;
let _webpushTried = false;
async function getWebpush() {
  if (_webpushTried) return _webpush;
  _webpushTried = true;
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) return null;
  try {
    const mod: any = await import('npm:web-push@3.6.7');
    _webpush = mod.default || mod;
    _webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
  } catch (e) {
    console.log('web-push load failed:', e);
    _webpush = null;
  }
  return _webpush;
}

// ---- Native push for the mobile app --------------------------------------
//
// The phone app registers a device token (POST /push/register-native), stored
// in push_subscriptions beside the browser subscriptions with a `native` field
// naming the platform. Android goes through Firebase Cloud Messaging, iOS
// straight to Apple. Each is off until its secrets are set:
//   FCM_SERVICE_ACCOUNT  the Firebase service-account JSON
//   APNS_KEY, APNS_KEY_ID, APNS_TEAM_ID  an Apple .p8 auth key and its ids
//   APNS_BUNDLE_ID (default com.kaps.office.mobile), APNS_PRODUCTION=true for
//   App Store / TestFlight builds (development builds use the sandbox).

// `urgent` makes the browser notification stay on screen until clicked (see
// public/sw.js); `tag` lets a later notification replace an earlier one.
type PushPayload = { title: string; body: string; url?: string; urgent?: boolean; tag?: string };

function b64url(bytes: Uint8Array | string): string {
  const raw = typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem: string): ArrayBuffer {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\\n/g, '').replace(/\s+/g, '');
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out.buffer;
}

async function signJwt(header: object, claims: object, key: CryptoKey, alg: AlgorithmIdentifier | EcdsaParams) {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const sig = new Uint8Array(await crypto.subtle.sign(alg, key, new TextEncoder().encode(input)));
  return `${input}.${b64url(sig)}`;
}

let _fcm: { projectId: string; token: string; expires: number } | null = null;
async function fcmAccess() {
  const raw = Deno.env.get('FCM_SERVICE_ACCOUNT');
  if (!raw) return null;
  if (_fcm && _fcm.expires > Date.now() + 60_000) return _fcm;
  const sa = JSON.parse(raw);
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const assertion = await signJwt({ alg: 'RS256', typ: 'JWT' }, {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  }, key, 'RSASSA-PKCS1-v1_5');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${assertion}`,
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error(`FCM auth failed: ${JSON.stringify(data)}`);
  _fcm = { projectId: sa.project_id, token: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return _fcm;
}

/** Returns false when the token is dead and should be dropped. */
async function sendFcm(token: string, p: PushPayload): Promise<boolean> {
  const auth = await fcmAccess();
  if (!auth) return true;
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
    body: JSON.stringify({
      message: {
        token,
        notification: { title: p.title, body: p.body },
        data: { url: p.url || '/' },
        android: {
          priority: 'HIGH',
          notification: { channel_id: 'kaps-default', icon: 'ic_stat_notify', color: '#1B5A8C' },
        },
      },
    }),
  });
  if (res.ok) return true;
  const text = await res.text();
  if (res.status === 404 || text.includes('UNREGISTERED')) return false;
  console.log('FCM send error:', res.status, text);
  return true;
}

let _apns: { jwt: string; issued: number } | null = null;
async function apnsJwt() {
  const p8 = Deno.env.get('APNS_KEY');
  const keyId = Deno.env.get('APNS_KEY_ID');
  const teamId = Deno.env.get('APNS_TEAM_ID');
  if (!p8 || !keyId || !teamId) return null;
  // Apple accepts a token for an hour and rejects refreshing it too often.
  if (_apns && Date.now() - _apns.issued < 50 * 60_000) return _apns.jwt;
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(p8),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const jwt = await signJwt({ alg: 'ES256', kid: keyId }, { iss: teamId, iat: Math.floor(Date.now() / 1000) },
    key, { name: 'ECDSA', hash: 'SHA-256' });
  _apns = { jwt, issued: Date.now() };
  return jwt;
}

async function sendApns(token: string, p: PushPayload): Promise<boolean> {
  const jwt = await apnsJwt();
  if (!jwt) return true;
  const host = Deno.env.get('APNS_PRODUCTION') === 'true' ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';
  const res = await fetch(`https://${host}/3/device/${token}`, {
    method: 'POST',
    headers: {
      authorization: `bearer ${jwt}`,
      'apns-topic': Deno.env.get('APNS_BUNDLE_ID') || 'com.kaps.office.mobile',
      'apns-push-type': 'alert',
      'apns-priority': '10',
    },
    body: JSON.stringify({ aps: { alert: { title: p.title, body: p.body }, sound: 'default' }, url: p.url || '/' }),
  });
  if (res.ok) return true;
  const text = await res.text();
  if (res.status === 410 || text.includes('BadDeviceToken') || text.includes('DeviceTokenNotForTopic')) return false;
  console.log('APNs send error:', res.status, text);
  return true;
}

// Send a push to all of a user's browsers and phones (best-effort).
// LOCAL_TEST=1 when this function runs on a developer's machine against the
// real database: notifications are logged, not sent, so testing does not
// alert the office. Never set in the deployed function.
const LOCAL_TEST = Deno.env.get('LOCAL_TEST') === '1';

async function sendPush(userId: string, payload: PushPayload) {
  if (!userId) return;
  try {
    const { data: subs } = await supabase.from('push_subscriptions').select('*').eq('user_id', userId);
    for (const s of subs || []) {
      let sub: any;
      try { sub = JSON.parse(s.subscription); } catch { continue; }

      if (sub?.native) {
        try {
          const alive = sub.native === 'ios' ? await sendApns(sub.token, payload) : await sendFcm(sub.token, payload);
          if (!alive) await supabase.from('push_subscriptions').delete().eq('id', s.id);
        } catch (e) {
          console.log('native push send error:', e);
        }
        continue;
      }

      const wp = await getWebpush();
      if (!wp) continue;
      try {
        await wp.sendNotification(sub, JSON.stringify(payload));
      } catch (e: any) {
        // Drop expired/invalid subscriptions
        if (e?.statusCode === 404 || e?.statusCode === 410) {
          await supabase.from('push_subscriptions').delete().eq('id', s.id);
        } else {
          console.log('push send error:', e?.statusCode || e);
        }
      }
    }
  } catch (e) {
    console.log('sendPush failed:', e);
  }
}

// Create an in-app notification AND a browser push for a user (best-effort).
async function notifyUser(
  userId: string, type: string, title: string, message: string,
  pushExtra: Pick<PushPayload, 'urgent' | 'tag'> = {},
) {
  if (!userId) return;
  if (LOCAL_TEST) { console.log(`[LOCAL_TEST] notification not sent to ${userId}: ${title}: ${message}`); return; }
  try {
    await supabase.from('notifications').insert([{
      id: `notif:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      user_id: userId,
      type,
      title,
      message: message || title,
      is_read: false,
    }]);
  } catch (e) {
    console.log('notifyUser failed:', e);
  }
  // Carry the type, not a view: the client owns the type -> section mapping
  // (src/app/utils/notifications.ts) and resolves it against the user's role.
  // This was hardcoded to '/', so every push click landed on the app root.
  const url = `/?notif=${encodeURIComponent(type)}`;
  await sendPush(userId, { title, body: message || title, url, ...pushExtra });
  await broadcastChange('notifications');
}

/**
 * Fan a notification out to everyone holding one of these roles. Used when a
 * step is owed to a desk rather than a named person: an approval nobody was
 * routed to, or billing work, which always belongs to Accounts.
 */
async function notifyRoles(roles: string[], type: string, title: string, message: string) {
  try {
    const { data } = await supabase
      .from('users').select('id').in('role', roles).eq('status', 'Active');
    for (const u of data || []) {
      await notifyUser(u.id, type, title, message);
    }
  } catch (e) {
    console.log('notifyRoles failed:', e);
  }
}

/**
 * Tell connected clients that something changed, so they refetch instead of
 * waiting for a poll.
 *
 * Deliberately carries no row data — only a topic name. Clients re-read through
 * the normal authorised endpoints, so the broadcast channel never becomes a way
 * to read the database, and RLS stays closed.
 *
 * Fire-and-forget: a failed broadcast must never fail the write that triggered
 * it. The client keeps a slow poll as a fallback for exactly that case.
 */
async function broadcastChange(topic: string) {
  try {
    const url = `${Deno.env.get('SUPABASE_URL')}/realtime/v1/api/broadcast`;
    const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        messages: [{ topic: 'office-changes', event: 'changed', payload: { topic } }],
      }),
    });
  } catch (e) {
    console.log('broadcastChange failed (clients will catch up on poll):', e);
  }
}

/**
 * Password hashing — PBKDF2-SHA256 via Web Crypto, so no dependency is needed.
 *
 * Passwords were stored as plaintext and the users table was readable with the
 * public anon key, so every account's password was retrievable by anyone. RLS
 * closes the read; this closes the storage.
 *
 * Stored form: pbkdf2$<iterations>$<salt-b64>$<hash-b64>
 */
const PBKDF2_ITERATIONS = 100_000;

const b64 = (buf: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(buf as ArrayBuffer)));
const unb64 = (s: string) =>
  Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function pbkdf2(password: string, salt: Uint8Array, iterations: number) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'],
  );
  return crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256,
  );
}

async function hashPassword(plain: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(plain, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(bits)}`;
}

const isHashed = (stored?: string | null) =>
  typeof stored === 'string' && stored.startsWith('pbkdf2$');

/**
 * True if `plain` matches. Accepts legacy plaintext so nobody is locked out
 * mid-migration — callers upgrade the row on a successful plaintext match.
 */
async function verifyPassword(plain: string, stored?: string | null): Promise<boolean> {
  if (!stored) return false;
  if (!isHashed(stored)) return plain === stored;
  const [, iterStr, saltB64, hashB64] = stored.split('$');
  const bits = await pbkdf2(plain, unb64(saltB64), Number(iterStr) || PBKDF2_ITERATIONS);
  // Constant-time-ish: compare every byte rather than bailing on the first diff.
  const a = new Uint8Array(bits);
  const b = unb64(hashB64);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Replace a verified plaintext password with its hash, once, on login. */
async function upgradePasswordHash(userId: string, plain: string) {
  try {
    await supabase.from('users').update({ password: await hashPassword(plain) }).eq('id', userId);
    console.log('Upgraded password to hashed form for', userId);
  } catch (e) {
    console.log('Password upgrade failed (login still succeeded):', e);
  }
}

/** "GST return — ACME Ltd", the one-line description every notification uses. */
function taskLabel(t: any) {
  return `${t?.task || 'Task'}${t?.client ? ' — ' + t.client : ''}`;
}

const TASK_COMMENT_KINDS = ['submission', 'change_request', 'approval', 'note'];

/**
 * Append one message to a task's approval thread.
 *
 * Returns the inserted row, or null if there was nothing to write or the write
 * failed. Never throws: a comment is part of a larger action (marking work done,
 * approving it), and losing the note must not roll back the status change that
 * carried it — the caller reports what it managed to do.
 */
async function addTaskComment(taskId: string, comment: any) {
  const message = String(comment?.message ?? '').trim();
  if (!message) return null;

  const kind = TASK_COMMENT_KINDS.includes(comment?.kind) ? comment.kind : 'note';
  try {
    const { data, error } = await supabase
      .from('task_comments')
      .insert([{
        id: `taskcomment:${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
        task_id: taskId,
        // Denormalised name, nullable id: the thread has to stay readable after
        // its author leaves the firm.
        author_id: comment?.authorId || null,
        author_name: comment?.authorName || 'Unknown',
        author_role: comment?.authorRole || null,
        kind,
        message,
      }])
      .select()
      .single();

    if (error) throw error;
    return data;
  } catch (e) {
    console.log('Failed to add task comment (the action itself still stands):', e);
    return null;
  }
}

// Enable logger
app.use('*', logger(console.log));

// Enable CORS for all routes and methods
app.use(
  "/*",
  cors({
    origin: "*",
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    exposeHeaders: ["Content-Length"],
    maxAge: 600,
  }),
);

// Health check endpoint
app.get("/make-server-0abfa7cf/health", (c) => {
  return c.json({ status: "ok" });
});

// ============================================
// LOGIN & LOCATION TRACKING
// ============================================

app.post('/make-server-0abfa7cf/login', async (c) => {
  try {
    const body = await c.req.json();
    const { email, password, latitude, longitude } = body;

    /**
     * IP and device come from the request, not the client payload.
     *
     * They used to be sent in the body — the browser asked api.ipify.org for
     * its own IP and passed navigator.userAgent along. That was lost when the
     * login screen was rewritten to send only email and password, so every
     * sign-in since has recorded blank IP, device and location. Reading the
     * headers here cannot be lost the same way, needs no third-party call, and
     * is harder to spoof than a value the client chooses.
     *
     * x-forwarded-for is a comma-separated chain; the client is the first hop.
     */
    const ipAddress =
      (c.req.header('x-forwarded-for') || '').split(',')[0].trim() ||
      c.req.header('x-real-ip') ||
      body.ipAddress ||
      null;
    const userAgent = c.req.header('user-agent') || body.userAgent || null;

    /**
     * Coordinates still have to come from the browser — only it can ask for
     * them, and only with the user's permission. Turn them into a place name
     * here, best-effort: a failed or slow lookup must never hold up a login.
     */
    let location = body.location || null;
    if (!location && latitude != null && longitude != null) {
      try {
        const geo = await fetch(
          `https://nominatim.openstreetmap.org/reverse?format=json&lat=${latitude}&lon=${longitude}&zoom=10`,
          { headers: { 'User-Agent': 'kaps-office/1.0' }, signal: AbortSignal.timeout(2500) },
        );
        const j = await geo.json();
        const a = j?.address || {};
        location = [a.city || a.town || a.village || a.county, a.state, a.country]
          .filter(Boolean).join(', ') || j?.display_name || null;
      } catch (e) {
        console.log('Reverse geocode failed (login continues):', e);
      }
    }

    console.log('=== LOGIN REQUEST ===');
    console.log('Login attempt for email:', email);
    console.log('Password provided:', password ? '***' : '(none)');

    // Find user by email (in production, use proper password hashing)
    const { data: users, error: userError } = await supabase
      .from('users')
      .select('*')
      .eq('email', email)
      .limit(1);

    if (userError) {
      console.log('Database error:', userError);
      throw userError;
    }

    if (!users || users.length === 0) {
      console.log('User not found for email:', email);
      return c.json({ success: false, error: 'Invalid email or password' }, 401);
    }

    const user = users[0];
    console.log('User found:', user.id, user.name, 'has password set:', user.password != null);

    // Fall back to the seed password only when the column was never populated.
    const stored = user.password ?? 'Pass@2026';
    const passwordOk = await verifyPassword(password, stored);

    // Never log the password, the stored value, or the comparison — these lines
    // used to print both in plaintext to the function logs.
    console.log('Password match:', passwordOk);

    if (!passwordOk) {
      // Log failed attempt
      const failedLoginId = `login:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

      // Try to log failed attempt (may fail if login_history table doesn't exist yet)
      try {
        await supabase.from('login_history').insert([{
          id: failedLoginId,
          user_id: user.id,
          user_name: user.name,
          user_email: user.email,
          latitude,
          longitude,
          location,
          ip_address: ipAddress,
          user_agent: userAgent,
          status: 'failed',
        }]);
      } catch (historyError) {
        console.log('Could not log failed login attempt (login_history table may not exist yet):', historyError);
      }

      return c.json({ success: false, error: 'Invalid email or password' }, 401);
    }

    // Rewrite the row in hashed form the first time a legacy plaintext password
    // is used, so the migration completes itself as people log in.
    if (!isHashed(user.password)) {
      await upgradePasswordHash(user.id, password);
    }

    // Update user's last login info (only update location columns if they exist)
    const updateData: any = {
      last_login: new Date().toISOString(),
    };

    // Add location fields if columns exist
    if (user.hasOwnProperty('last_login_latitude') || latitude !== null) {
      updateData.last_login_latitude = latitude;
      updateData.last_login_longitude = longitude;
      updateData.last_login_location = location;
      updateData.last_login_ip = ipAddress;
    }

    await supabase
      .from('users')
      .update(updateData)
      .eq('id', user.id);

    // Log successful login (may fail if login_history table doesn't exist yet)
    try {
      const loginId = `login:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      await supabase.from('login_history').insert([{
        id: loginId,
        user_id: user.id,
        user_name: user.name,
        user_email: user.email,
        latitude,
        longitude,
        location,
        ip_address: ipAddress,
        user_agent: userAgent,
        status: 'success',
      }]);
    } catch (historyError) {
      console.log('Could not log successful login (login_history table may not exist yet):', historyError);
    }

    return c.json({
      success: true,
      data: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        lastLoginLocation: location,
      }
    });
  } catch (error) {
    console.log('Error during login:', error);
    return c.json({ success: false, error: 'Login failed', details: String(error) }, 500);
  }
});

/**
 * Every user's sign-ins, for the admin audit view.
 *
 * Declared before the /:userId route: Hono matches in order, so a literal path
 * registered afterwards would be swallowed by the parameterised one.
 *
 * Access is enforced in the UI, which is where every other permission in this
 * app is decided — the endpoints themselves are reachable by anyone holding the
 * anon key. Worth closing properly one day; noting it rather than implying this
 * is a security boundary.
 */
app.get('/make-server-0abfa7cf/login-history', async (c) => {
  try {
    const { data, error } = await supabase
      .from('login_history')
      .select('*')
      .order('login_time', { ascending: false })
      .limit(500);

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching all login history:', error);
    return c.json({ success: false, error: 'Failed to fetch login history' }, 500);
  }
});

app.get('/make-server-0abfa7cf/login-history/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');

    const { data, error } = await supabase
      .from('login_history')
      .select('*')
      .eq('user_id', userId)
      .order('login_time', { ascending: false })
      .limit(50);

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching login history:', error);
    return c.json({ success: false, error: 'Failed to fetch login history' }, 500);
  }
});

// ============================================
// TASKS ENDPOINTS
// ============================================

app.get('/make-server-0abfa7cf/tasks', async (c) => {
  try {
    const { data, error } = await supabase
      .from('tasks')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching tasks:', error);
    return c.json({ success: false, error: 'Failed to fetch tasks', details: String(error) }, 500);
  }
});

app.get('/make-server-0abfa7cf/tasks/user/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');

    const { data, error } = await supabase
      .from('tasks')
      .select('*')
      .eq('assigned_to_id', userId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching user tasks:', error);
    return c.json({ success: false, error: 'Failed to fetch user tasks' }, 500);
  }
});

app.post('/make-server-0abfa7cf/tasks', async (c) => {
  try {
    const body = await c.req.json();
    const taskId = `task:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    // A task is priced before it exists. Zero is a real answer (work that will
    // not be billed); a missing or unreadable amount is not.
    const expectedAmount = Number(body.budgetedFee);
    if (body.budgetedFee === undefined || body.budgetedFee === null || body.budgetedFee === '' ||
        !Number.isFinite(expectedAmount) || expectedAmount < 0) {
      return c.json({ success: false, error: 'Enter the expected amount for this task' }, 400);
    }

    console.log('=== TASK CREATE REQUEST ===');
    console.log('Request body:', JSON.stringify(body, null, 2));

    const task: any = {
      id: taskId,
      client: body.client,
      task: body.task,
      category: body.category,
      assigned_to: body.assignedTo,
      assigned_to_id: body.assignedToId,
      priority: body.priority,
      // A new assignment can start immediately. Approval happens only after
      // the assignee submits the finished work.
      status: 'Pending',
      start_date: body.startDate,
      target_date: body.targetDate,
      completion_date: body.completionDate || null,
      estimated_hours: body.estimatedHours || 0,
      budgeted_fee: expectedAmount,
      hours_logged: 0,
      comments: body.comments || '',
    };

    // Add created_by fields if provided
    if (body.createdBy !== undefined) task.created_by = body.createdBy;
    if (body.createdById !== undefined) task.created_by_id = body.createdById;
    // Who the approval is routed to. Null is meaningful: any partner may take it.
    if (body.approverId !== undefined) task.approver_id = body.approverId || null;
    if (body.approverName !== undefined) task.approver_name = body.approverName || null;

    console.log('Task object to insert:', JSON.stringify(task, null, 2));

    const { data, error } = await supabase
      .from('tasks')
      .insert([task])
      .select()
      .single();

    if (error) {
      console.log('=== SUPABASE CREATE ERROR ===');
      console.log('Error object:', error);
      console.log('Error code:', error.code);
      console.log('Error message:', error.message);
      console.log('Error details:', error.details);
      console.log('Error hint:', error.hint);
      throw error;
    }

    console.log('Task created successfully:', data);

    const newLabel = taskLabel(body);
    if (body.assignedToId) {
      await notifyUser(body.assignedToId, 'assignment', 'New task assigned', newLabel);
    }

    await broadcastChange('tasks');

    return c.json({ success: true, data });
  } catch (error: any) {
    console.log('=== CREATE CATCH BLOCK ERROR ===');
    console.log('Error type:', typeof error);
    console.log('Error:', error);
    console.log('Full error object:', JSON.stringify(error, null, 2));

    const errorMessage = error?.message || error?.msg || 'Unknown error';
    const errorCode = error?.code || '';
    const errorDetails = typeof error?.details === 'object'
      ? JSON.stringify(error?.details)
      : (error?.details || '');
    const errorHint = error?.hint || '';

    console.log('Extracted error message:', errorMessage);
    console.log('Extracted error code:', errorCode);
    console.log('Extracted error details:', errorDetails);
    console.log('Extracted error hint:', errorHint);

    return c.json({
      success: false,
      error: 'Failed to create task',
      message: errorMessage,
      code: errorCode,
      details: errorDetails,
      hint: errorHint,
      fullError: JSON.stringify(error)
    }, 500);
  }
});

app.put('/make-server-0abfa7cf/tasks/:taskId', async (c) => {
  try {
    const taskId = c.req.param('taskId');
    const body = await c.req.json();

    console.log('=== TASK UPDATE REQUEST ===');
    console.log('Task ID:', taskId);
    console.log('Request body:', JSON.stringify(body, null, 2));

    const updates: any = {};
    // Basic task fields
    if (body.task !== undefined) updates.task = body.task;
    if (body.category !== undefined) updates.category = body.category;
    if (body.client !== undefined) updates.client = body.client;
    if (body.status !== undefined) updates.status = body.status;
    if (body.priority !== undefined) updates.priority = body.priority;
    if (body.startDate !== undefined) updates.start_date = body.startDate;
    if (body.targetDate !== undefined) updates.target_date = body.targetDate;
    // The approver's intended division, carried to Accounts. Null clears it.
    if (body.billingShares !== undefined) updates.billing_shares = body.billingShares || null;
    if (body.completionDate !== undefined) updates.completion_date = body.completionDate;
    if (body.hoursLogged !== undefined) updates.hours_logged = body.hoursLogged;
    if (body.comments !== undefined) updates.comments = body.comments;

    // The expected amount, confirmed or corrected whenever the task is reassigned.
    if (body.budgetedFee !== undefined) {
      const expectedAmount = Number(body.budgetedFee);
      if (!Number.isFinite(expectedAmount) || expectedAmount < 0) {
        return c.json({ success: false, error: 'Enter a valid expected amount' }, 400);
      }
      updates.budgeted_fee = expectedAmount;
    }

    // Billing fields - only add if provided
    if (body.billingFees !== undefined) updates.billing_fees = body.billingFees;
    if (body.taxableAmount !== undefined) updates.taxable_amount = body.taxableAmount;
    if (body.billingDescription !== undefined) updates.billing_description = body.billingDescription;

    // A task changed directly to Billed still needs the same attribution as a
    // billing record. Only the two people responsible for billing may be named;
    // resolve the name from the user row instead of trusting browser text.
    if (body.status === 'Billed') {
      if (!body.billedById) {
        return c.json({ success: false, error: 'Select who billed this task' }, 400);
      }
      const { data: biller } = await supabase
        .from('users')
        .select('id, name')
        .eq('id', body.billedById)
        .maybeSingle();
      const allowedBillers = new Set(['abhishek patel', 'brijesh pitroda']);
      if (!biller || !allowedBillers.has(String(biller.name || '').trim().toLowerCase())) {
        return c.json({ success: false, error: 'Billed by must be Abhishek Patel or Brijesh Pitroda' }, 400);
      }
      updates.billed_by_id = biller.id;
      updates.billed_by_name = biller.name;
    } else if (body.status !== undefined) {
      updates.billed_by_id = null;
      updates.billed_by_name = null;
    }

    // Approval routing. These were previously accepted from the client and
    // silently discarded, so nothing recorded who a task was routed to or who
    // signed it off — and the completion approval had no one to go back to.
    if (body.approverId !== undefined) updates.approver_id = body.approverId || null;
    if (body.approverName !== undefined) updates.approver_name = body.approverName || null;
    if (body.approvedById !== undefined) updates.approved_by_id = body.approvedById || null;
    if (body.approvedBy !== undefined) updates.approved_by_name = body.approvedBy || null;
    if (body.approvedAt !== undefined) updates.approved_at = body.approvedAt || null;

    // Reassignment fields - only add if provided
    if (body.assignedTo !== undefined) updates.assigned_to = body.assignedTo;
    if (body.assignedToId !== undefined) updates.assigned_to_id = body.assignedToId;
    if (body.assignmentStatus !== undefined) updates.assignment_status = body.assignmentStatus;
    if (body.reassignedFromId !== undefined) updates.reassigned_from_id = body.reassignedFromId;
    if (body.reassignedFromName !== undefined) updates.reassigned_from_name = body.reassignedFromName;
    if (body.originallyAssignedById !== undefined) updates.originally_assigned_by_id = body.originallyAssignedById;
    if (body.originallyAssignedByName !== undefined) updates.originally_assigned_by_name = body.originallyAssignedByName;
    if (body.reassignedAt !== undefined) updates.reassigned_at = body.reassignedAt;

    // Rejection reason — stored in comments since tasks table has no rejection_reason column
    if (body.rejectionReason !== undefined && body.rejectionReason.trim()) {
      const existingComments = updates.comments || '';
      const rejectionNote = `[Rejected by ${body.approvedBy || 'Partner'}]: ${body.rejectionReason}`;
      updates.comments = existingComments ? `${existingComments}\n${rejectionNote}` : rejectionNote;
    }

    // Read the row first: several notifications depend on what CHANGED, not on
    // the new value alone. Approving finished work and rejecting it both leave
    // the task in a plain status, and only the previous one tells them apart.
    let { data: prev, error: prevError } = await supabase
      .from('tasks')
      .select('status, assigned_to_id, assignment_status, changes_requested_at, revision_count')
      .eq('id', taskId)
      .maybeSingle();

    // Before add-task-comments.sql has been run those two columns do not exist,
    // and asking for them fails the whole read — which would leave `prev` empty
    // and make every update look like a status change. Fall back to the columns
    // that have always been there.
    if (prevError) {
      console.log('Falling back to the pre-thread task columns:', prevError.message);
      ({ data: prev } = await supabase
        .from('tasks')
        .select('status, assigned_to_id, assignment_status')
        .eq('id', taskId)
        .maybeSingle());
    }

    /**
     * The approval conversation, kept in step with the status.
     *
     * A change request opens an outstanding item on the task, so the assignee's
     * dashboard can say "you are being waited on" from the task list alone
     * without fetching a thread per row. Resubmitting the work closes it and
     * counts the round, which is what tells an approver they are looking at the
     * same work for the third time.
     */
    const comment = body.comment;
    const commentKind = TASK_COMMENT_KINDS.includes(comment?.kind) ? comment.kind : null;
    const commentText = String(comment?.message ?? '').trim();

    if (commentKind === 'change_request' && commentText) {
      updates.changes_requested_at = new Date().toISOString();
      updates.changes_requested_by = comment?.authorName || 'Approver';
      updates.changes_requested_note = commentText;
    } else if (
      // Either gate: a new task going back for sign-off, or finished work going
      // back for approval. Both mean whatever was asked for has been answered.
      body.status === 'Pending Approval - Completion' ||
      body.status === 'Pending Approval'
    ) {
      updates.changes_requested_at = null;
      updates.changes_requested_by = null;
      updates.changes_requested_note = null;
      // Only a task that was actually sent back counts as a revision — a first
      // submission is round zero.
      if (prev?.changes_requested_at) {
        updates.revision_count = (prev.revision_count || 0) + 1;
      }
    }

    console.log('Updates object:', JSON.stringify(updates, null, 2));

    let { data, error } = await supabase
      .from('tasks')
      .update(updates)
      .eq('id', taskId)
      .select()
      .single();

    /**
     * The change-request columns arrive with add-task-comments.sql, which is run
     * by hand in the SQL editor — so there is a window where this function is
     * deployed and the columns are not. Postgres 42703 is "undefined column";
     * rather than fail the whole write, drop the bookkeeping and let the status
     * change through. Losing the banner is recoverable, losing the ability to
     * mark work done is not.
     */
    if (error?.code === '42703') {
      console.log('Change-request columns missing — retrying without them. Run add-task-comments.sql.');
      for (const col of ['changes_requested_at', 'changes_requested_by', 'changes_requested_note', 'revision_count']) {
        delete updates[col];
      }
      ({ data, error } = await supabase
        .from('tasks')
        .update(updates)
        .eq('id', taskId)
        .select()
        .single());
    }

    if (error) {
      console.log('=== SUPABASE ERROR ===');
      console.log('Error object:', error);
      console.log('Error code:', error.code);
      console.log('Error message:', error.message);
      console.log('Error details:', error.details);
      console.log('Error hint:', error.hint);
      throw error;
    }

    console.log('Task updated successfully:', data);

    /**
     * Lifecycle notifications. Every one is addressed to the person the next
     * move belongs to — these are personal, unlike announcements, which are
     * broadcast. Best-effort throughout: a notification must never fail the
     * write that triggered it.
     */
    const label = taskLabel(data);
    const statusChanged = data?.status !== prev?.status;

    // Write the note only once the status change it belongs to has stuck, so a
    // failed update never leaves an orphaned "sent back for changes" in the
    // thread describing something that did not happen.
    const savedComment = comment ? await addTaskComment(taskId, comment) : null;
    // Notifications read better with the note attached than as a bare "sent
    // back" the recipient has to open the task to understand.
    const withNote = (text: string) =>
      savedComment ? `${text} — “${savedComment.message}”` : text;

    // Handed to someone else. Fires on reassignment as well as first assignment.
    if (body.assignedToId && prev?.assigned_to_id && body.assignedToId !== prev.assigned_to_id) {
      await notifyUser(body.assignedToId, 'assignment', 'Task assigned to you', label);

      // The person losing it needs to know it left their plate, and the partner
      // who owns the approval needs to know who is doing the work now. Only the
      // incoming assignee was told before, while the reassign dialog claimed
      // the original assigner and every partner had been notified.
      await notifyUser(prev.assigned_to_id, 'assignment', 'Task reassigned away from you', label);
      if (data?.approver_id && data.approver_id !== body.assignedToId && data.approver_id !== prev.assigned_to_id) {
        await notifyUser(data.approver_id, 'assignment', 'Task reassigned', label);
      }
    }

    /**
     * A handover was answered. Everyone with a stake is told: the person who
     * handed it over, the one who took or refused it, the partner approving the
     * task, and the admins.
     *
     * Nothing was sent for this before — you could reassign a task and never
     * learn whether it had been picked up or refused.
     *
     * `actedById` comes from the client so the person who just clicked Accept
     * or Reject is not told about their own action.
     */
    const assignmentAnswered =
      body.assignmentStatus !== undefined &&
      prev?.assignment_status !== data?.assignment_status &&
      (data?.assignment_status === 'Accepted' || data?.assignment_status === 'Rejected');

    if (assignmentAnswered) {
      const accepted = data.assignment_status === 'Accepted';
      const who = data.assigned_to || 'The assignee';
      const title = accepted ? 'Reassignment accepted' : 'Reassignment rejected';
      const detail = accepted
        ? `${who} accepted ${label}`
        : `${who} rejected ${label}${body.rejectionReason ? ` — ${body.rejectionReason}` : ''}`;

      const recipients = new Set<string>();
      if (data.reassigned_from_id) recipients.add(data.reassigned_from_id);
      if (data.assigned_to_id) recipients.add(data.assigned_to_id);
      if (data.approver_id) recipients.add(data.approver_id);
      try {
        const { data: admins } = await supabase
          .from('users').select('id').eq('role', 'admin').eq('status', 'Active');
        for (const a of admins || []) recipients.add(a.id);
      } catch (e) {
        console.log('could not load admins for reassignment notice:', e);
      }
      recipients.delete(body.actedById);

      for (const uid of recipients) {
        await notifyUser(uid, accepted ? 'task_acceptance' : 'task_rejection', title, detail);
      }
    }

    if (statusChanged) {
      if (data?.status === 'Pending Approval - Completion') {
        // Finished work needs sign-off. Routed to its approver, or to any
        // partner if it was never routed to anyone. A resubmission says so:
        // the approver has seen this work before and asked for changes.
        const resubmitted = (data.revision_count || 0) > 0;
        const title = resubmitted
          ? 'Reworked and resubmitted for approval'
          : 'Work ready for your approval';
        if (data.approver_id) {
          await notifyUser(data.approver_id, 'task', title, withNote(label));
        } else {
          await notifyRoles(['partner', 'admin'], 'task',
            resubmitted ? 'Reworked and resubmitted for approval' : 'Work ready for approval',
            withNote(label));
        }
      } else if (data?.status === 'Pending for Billing') {
        // Approved: tell the person who did the work, and the desk that bills it.
        if (data.assigned_to_id) {
          await notifyUser(data.assigned_to_id, 'task', 'Work approved, sent for billing', withNote(label));
        }
        await notifyRoles(['team-leader'], 'task', 'Task ready to bill', withNote(label));
      } else if (data?.status === 'Pending' && data?.assigned_to_id) {
        // Leaving the new-task gate: approved if a signature came with it,
        // sent back if not.
        if (body.approvedBy) {
          await notifyUser(data.assigned_to_id, 'task', 'Task approved & assigned', withNote(label));
        } else if (prev?.status === 'Pending Approval') {
          await notifyUser(data.assigned_to_id, 'task_rejection', 'Task sent back', withNote(label));
        }
      } else if (
        data?.status === 'In Progress' &&
        prev?.status === 'Pending Approval - Completion' &&
        data?.assigned_to_id
      ) {
        // The only way back to In Progress from the completion gate is a
        // rejection — approving sends it to Pending for Billing instead.
        await notifyUser(data.assigned_to_id, 'task_rejection',
          'Work sent back for changes', withNote(label));
      }
    } else if (savedComment && savedComment.kind === 'note') {
      /**
       * A comment on its own, with nothing else moving — someone adding to the
       * thread mid-flight. It goes to the other side of the approval: the
       * assignee hears from the approver and vice versa. Without this a question
       * asked in the thread would sit unread until somebody happened to open the
       * task.
       */
      const recipients = new Set<string>();
      if (data?.assigned_to_id) recipients.add(data.assigned_to_id);
      if (data?.approver_id) recipients.add(data.approver_id);
      recipients.delete(savedComment.author_id);

      for (const uid of recipients) {
        await notifyUser(uid, 'task', `${savedComment.author_name} commented`, withNote(label));
      }
    }

    await broadcastChange('tasks');

    return c.json({ success: true, data });
  } catch (error: any) {
    console.log('=== CATCH BLOCK ERROR ===');
    console.log('Error type:', typeof error);
    console.log('Error:', error);
    
    // Extract detailed error information from Supabase error object
    const errorMessage = error?.message || error?.msg || 'Unknown error';
    const errorCode = error?.code || '';
    const errorDetails = error?.details || '';
    const errorHint = error?.hint || '';
    
    console.log('Extracted error message:', errorMessage);
    console.log('Extracted error code:', errorCode);
    console.log('Extracted error details:', errorDetails);
    console.log('Extracted error hint:', errorHint);
    
    return c.json({ 
      success: false, 
      error: 'Failed to update task', 
      message: errorMessage,
      code: errorCode,
      details: errorDetails,
      hint: errorHint
    }, 500);
  }
});

app.delete('/make-server-0abfa7cf/tasks/:taskId', async (c) => {
  try {
    const taskId = c.req.param('taskId');

    console.log('=== TASK DELETE REQUEST ===');
    console.log('Task ID:', taskId);

    const { data, error } = await supabase
      .from('tasks')
      .delete()
      .eq('id', taskId)
      .select()
      .single();

    if (error) {
      console.log('=== SUPABASE DELETE ERROR ===');
      console.log('Error:', error);
      throw error;
    }

    console.log('Task deleted successfully:', data);

    await broadcastChange('tasks');

    return c.json({ success: true, data });
  } catch (error: any) {
    console.log('=== DELETE CATCH BLOCK ERROR ===');
    console.log('Error:', error);

    const errorMessage = error?.message || 'Unknown error';
    const errorCode = error?.code || '';

    return c.json({
      success: false,
      error: 'Failed to delete task',
      message: errorMessage,
      code: errorCode
    }, 500);
  }
});

// ============================================
// TASK COMMENTS — the approval conversation
// ============================================
// Read whole and in order: the point of the thread is the sequence of rounds,
// so there is no paging and no reverse sort.

app.get('/make-server-0abfa7cf/tasks/:taskId/comments', async (c) => {
  try {
    const taskId = c.req.param('taskId');

    const { data, error } = await supabase
      .from('task_comments')
      .select('*')
      .eq('task_id', taskId)
      .order('created_at', { ascending: true });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error: any) {
    console.log('Error fetching task comments:', error);
    return c.json({
      success: false,
      error: 'Failed to fetch task comments',
      message: error?.message || 'Unknown error',
      code: error?.code || '',
    }, 500);
  }
});

/**
 * Add a comment without moving the task. The status-changing cases — submitting
 * work, requesting changes, approving — send their note along with the status
 * on PUT /tasks/:taskId instead, so the two land together.
 */
app.post('/make-server-0abfa7cf/tasks/:taskId/comments', async (c) => {
  try {
    const taskId = c.req.param('taskId');
    const body = await c.req.json();

    if (!String(body?.message ?? '').trim()) {
      return c.json({ success: false, error: 'A comment cannot be empty' }, 400);
    }

    const saved = await addTaskComment(taskId, body);
    if (!saved) {
      return c.json({ success: false, error: 'Failed to add comment' }, 500);
    }

    // Tell the other side of the approval, the same way a comment carried on a
    // status change does.
    const { data: task } = await supabase
      .from('tasks').select('task, client, assigned_to_id, approver_id').eq('id', taskId).maybeSingle();

    if (task) {
      const recipients = new Set<string>();
      if (task.assigned_to_id) recipients.add(task.assigned_to_id);
      if (task.approver_id) recipients.add(task.approver_id);
      recipients.delete(saved.author_id);

      for (const uid of recipients) {
        await notifyUser(uid, 'task', `${saved.author_name} commented`,
          `${taskLabel(task)} — “${saved.message}”`);
      }
    }

    await broadcastChange('tasks');

    return c.json({ success: true, data: saved });
  } catch (error: any) {
    console.log('Error adding task comment:', error);
    return c.json({
      success: false,
      error: 'Failed to add comment',
      message: error?.message || 'Unknown error',
      code: error?.code || '',
    }, 500);
  }
});

// ============================================
// USERS ENDPOINTS
// ============================================

app.get('/make-server-0abfa7cf/users', async (c) => {
  try {
    const { data, error } = await supabase
      .from('users')
      .select('*')
      .order('role', { ascending: true });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching users:', error);
    return c.json({ success: false, error: 'Failed to fetch users' }, 500);
  }
});

app.get('/make-server-0abfa7cf/users/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');

    const { data, error } = await supabase
      .from('users')
      .select('*')
      .eq('id', userId)
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error fetching user:', error);
    return c.json({ success: false, error: 'Failed to fetch user' }, 500);
  }
});

app.post('/make-server-0abfa7cf/users', async (c) => {
  try {
    const body = await c.req.json();

    console.log('=== CREATE USER REQUEST ===');
    console.log('Request body:', JSON.stringify(body, null, 2));

    // Validate required fields
    if (!body.name || !body.email || !body.role) {
      return c.json({
        success: false,
        error: 'Missing required fields',
        details: 'Name, email, and role are required'
      }, 400);
    }

    /*
     * A partner may take on staff; only an admin may make another admin,
     * partner or director.
     *
     * The narrower rule rather than "admin creates everyone", because partners
     * do hire and there is no reason to route that through the office. What
     * they must not be able to do is mint authority — including their own, by
     * creating a second privileged account and signing in as it.
     */
    if (isPrivileged(body.role) && !isAdminRole(await actorRole(c.req.query('actedById')))) {
      return c.json({
        success: false,
        error: 'Only an admin can create an admin, partner or director',
      }, 403);
    }

    const userId = `user:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    const user = {
      id: userId,
      name: body.name,
      email: body.email,
      role: body.role,
      status: body.status || 'Active',
      password: await hashPassword(body.password || 'Pass@2026'),
    };

    console.log('User object to insert:', JSON.stringify(user, null, 2));

    // Try to insert
    const { data, error } = await supabase
      .from('users')
      .insert([user])
      .select()
      .single();

    console.log('Insert result - data:', data);
    console.log('Insert result - error:', error);

    if (error) {
      console.log('=== DATABASE ERROR ===');
      console.log('Error code:', error.code);
      console.log('Error message:', error.message);
      console.log('Error details:', error.details);
      console.log('Error hint:', error.hint);
      console.log('Full error object:', JSON.stringify(error, null, 2));

      // Handle specific errors
      if (error.code === '23505') {
        return c.json({
          success: false,
          error: 'Email already exists',
          details: 'A user with this email already exists. Please use a different email.'
        }, 400);
      }

      if (error.code === '42703') {
        return c.json({
          success: false,
          error: 'Database column missing',
          details: 'The password column does not exist. Please run: ALTER TABLE users ADD COLUMN password TEXT DEFAULT \'Pass@2026\';'
        }, 500);
      }

      if (error.message && error.message.toLowerCase().includes('password')) {
        return c.json({
          success: false,
          error: 'Password column missing',
          details: 'Run this SQL: ALTER TABLE users ADD COLUMN IF NOT EXISTS password TEXT DEFAULT \'Pass@2026\';'
        }, 500);
      }

      return c.json({
        success: false,
        error: 'Database error',
        details: error.message || error.details || error.hint || 'Unknown database error',
        errorCode: error.code || 'UNKNOWN'
      }, 500);
    }

    console.log('=== USER CREATED SUCCESSFULLY ===');
    console.log('User ID:', data.id);
    console.log('User name:', data.name);

    await broadcastChange('users');


    return c.json({ success: true, data });

  } catch (error: any) {
    console.log('=== CATCH BLOCK ERROR ===');
    console.log('Error object:', error);
    console.log('Error name:', error?.name);
    console.log('Error message:', error?.message);
    console.log('Error stack:', error?.stack);

    // Try multiple ways to get error info
    let errorMsg = 'Unknown error';
    if (error?.message) {
      errorMsg = error.message;
    } else if (typeof error === 'string') {
      errorMsg = error;
    } else {
      try {
        errorMsg = JSON.stringify(error);
      } catch {
        errorMsg = String(error);
      }
    }

    return c.json({
      success: false,
      error: 'Failed to create user',
      details: errorMsg,
      errorType: typeof error,
      errorName: error?.name || 'Unknown'
    }, 500);
  }
});

/**
 * Who a person is, straight from the database.
 *
 * The browser holds the anon key and can claim to be anybody, so a role sent
 * from it is a request, never a fact. Anything that turns on the caller's
 * authority has to look them up here first.
 */
async function actorRole(actorId: unknown): Promise<string | null> {
  if (!actorId || typeof actorId !== 'string') return null;
  const { data } = await supabase.from('users').select('role').eq('id', actorId).maybeSingle();
  return data?.role ?? null;
}

/** Kebab-case and TitleCase both live in this column. Compare on one. */
const isAdminRole = (role: string | null) => (role || '').trim().toLowerCase() === 'admin';

/** The roles that carry authority over the firm and its money. */
const PRIVILEGED = ['admin', 'partner', 'director'];
const isPrivileged = (role: unknown) =>
  PRIVILEGED.includes(String(role || '').trim().toLowerCase());

/**
 * Open a member's account to look at it, for when they cannot give their
 * password. Takes the admin's own password, never touches the member's, and
 * does not open the account unless the use was recorded.
 *
 * Recorded in login_history against the member, with who opened it in
 * `location`; the `adminview:` id prefix is what Login History labels it by.
 *
 * View-only is enforced by the app (fetchAPI), not here: the API identifies
 * callers by the id they send and has no sessions to restrict.
 */
app.post('/make-server-0abfa7cf/users/:userId/open-account', async (c) => {
  try {
    const { data: admin, error: adminError } = await supabase.from('users')
      .select('id, name, role, status, password').eq('id', c.req.query('actedById') || '').maybeSingle();
    if (adminError) throw adminError;
    if (!admin || !isAdminRole(admin.role) || admin.status !== 'Active') {
      return c.json({ success: false, error: 'Only an active admin can open another account' }, 403);
    }

    const { data: member, error: memberError } = await supabase.from('users')
      .select('id, name, email, role, status').eq('id', c.req.param('userId')).maybeSingle();
    if (memberError) throw memberError;
    if (!member || member.status !== 'Active') {
      return c.json({ success: false, error: 'This account is not active' }, 404);
    }
    if (member.id === admin.id) {
      return c.json({ success: false, error: 'This is your own account' }, 400);
    }

    const body = await c.req.json().catch(() => ({}));
    const passwordOk = typeof body.password === 'string' && !!body.password &&
      await verifyPassword(body.password, admin.password);

    const { error: logError } = await supabase.from('login_history').insert([{
      id: `adminview:${crypto.randomUUID()}`,
      user_id: member.id,
      user_name: member.name,
      user_email: member.email,
      location: `${passwordOk ? 'Opened' : 'Attempted'} by ${admin.name} (admin, view only)`,
      ip_address: (c.req.header('x-forwarded-for') || '').split(',')[0].trim() || null,
      user_agent: c.req.header('user-agent') || null,
      status: passwordOk ? 'success' : 'failed',
    }]);

    if (!passwordOk) return c.json({ success: false, error: 'Incorrect admin password' }, 403);
    if (logError) throw logError;

    return c.json({
      success: true,
      data: { id: member.id, name: member.name, email: member.email, role: member.role },
    });
  } catch (error) {
    console.log('Error opening account:', error);
    return c.json({ success: false, error: 'Failed to open account' }, 500);
  }
});

app.put('/make-server-0abfa7cf/users/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');
    const body = await c.req.json();

    console.log('Updating user:', userId, 'with data:', JSON.stringify(body));

    /*
     * Changing a role is an admin's decision, and until now it was nobody's.
     *
     * This handler took the request body and wrote it to the row as it stood —
     * so anything able to reach the API could send {role:'admin'} for its own id
     * and become one. The role is the only thing standing between a staff login
     * and the firm's billing, so it is the one field that has to prove who is
     * asking before it moves.
     *
     * `actedById` is looked up rather than trusted: a role that arrives in the
     * request is a claim, and claims are free.
     */
    if (body.role !== undefined) {
      const { data: target } = await supabase
        .from('users').select('role').eq('id', userId).maybeSingle();

      if (String(target?.role || '') !== String(body.role)) {
        if (!isAdminRole(await actorRole(c.req.query('actedById')))) {
          return c.json({
            success: false,
            error: 'Only an admin can change a role',
          }, 403);
        }
      }
    }


    const { data, error } = await supabase
      .from('users')
      .update(body)
      .eq('id', userId)
      .select()
      .single();

    if (error) {
      console.log('Supabase error updating user:', error);
      throw error;
    }

    console.log('User updated successfully:', data);
    await broadcastChange('users');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error updating user:', error);
    console.log('Error details:', {
      message: error?.message,
      code: error?.code,
      details: error?.details,
      hint: error?.hint,
    });
    return c.json({ 
      success: false, 
      error: 'Failed to update user',
      details: error?.message || 'Unknown error',
      code: error?.code,
      hint: error?.hint,
    }, 500);
  }
});

app.delete('/make-server-0abfa7cf/users/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');

    const { error } = await supabase
      .from('users')
      .delete()
      .eq('id', userId);

    if (error) throw error;

    await broadcastChange('users');


    return c.json({ success: true, message: 'User deleted' });
  } catch (error) {
    console.log('Error deleting user:', error);
    return c.json({ success: false, error: 'Failed to delete user' }, 500);
  }
});

// ============================================
// CALENDAR/IMPORTANT DATES ENDPOINTS
// ============================================

app.get('/make-server-0abfa7cf/calendar-events', async (c) => {
  try {
    const events = await kvStore.getByPrefix('calendar_event:');
    return c.json({ success: true, data: events });
  } catch (error) {
    console.log('Error fetching calendar events:', error);
    return c.json({ success: false, error: 'Failed to fetch calendar events' }, 500);
  }
});

app.post('/make-server-0abfa7cf/calendar-events', async (c) => {
  try {
    const body = await c.req.json();
    const eventId = `calendar_event:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    const eventData = {
      id: eventId,
      title: body.title,
      description: body.description,
      event_date: body.eventDate,
      event_type: body.eventType, // 'due-date', 'birthday', 'holiday', 'other'
      recurring: body.recurring || false,
      created_by: body.createdBy,
      created_at: new Date().toISOString(),
    };

    await kvStore.set(eventId, eventData);
    return c.json({ success: true, data: eventData });
  } catch (error) {
    console.log('Error creating calendar event:', error);
    return c.json({ success: false, error: 'Failed to create calendar event' }, 500);
  }
});

app.put('/make-server-0abfa7cf/calendar-events/:eventId', async (c) => {
  try {
    const eventId = c.req.param('eventId');
    const body = await c.req.json();

    const existing = await kvStore.get(eventId);
    if (!existing) {
      return c.json({ success: false, error: 'Event not found' }, 404);
    }

    const updatedData = {
      ...existing,
      title: body.title,
      description: body.description,
      event_date: body.eventDate,
      event_type: body.eventType,
      recurring: body.recurring,
      updated_at: new Date().toISOString(),
    };

    await kvStore.set(eventId, updatedData);
    return c.json({ success: true, data: updatedData });
  } catch (error) {
    console.log('Error updating calendar event:', error);
    return c.json({ success: false, error: 'Failed to update calendar event' }, 500);
  }
});

app.delete('/make-server-0abfa7cf/calendar-events/:eventId', async (c) => {
  try {
    const eventId = c.req.param('eventId');
    await kvStore.del(eventId);
    return c.json({ success: true, message: 'Calendar event deleted' });
  } catch (error) {
    console.log('Error deleting calendar event:', error);
    return c.json({ success: false, error: 'Failed to delete calendar event' }, 500);
  }
});

// ============================================
// ANNOUNCEMENTS ENDPOINTS
// ============================================

/**
 * Urgent announcements pop up full-screen on every screen until each recipient
 * clicks "I've read this". An acknowledgement is its own KV row rather than a
 * list on the announcement: when an alert goes out, many people acknowledge
 * within seconds of each other, and read-modify-write on one record would lose
 * some of them.
 *
 * The prefix must NOT start with "announcement:" — getByPrefix('announcement:')
 * lists announcements, and acknowledgements would show up in it as phantoms.
 */
const ACK_PREFIX = 'ann_ack:';
const ackKey = (announcementId: string, userId: string) => `${ACK_PREFIX}${announcementId}|${userId}`;
const ackPrefixFor = (announcementId: string) => `${ACK_PREFIX}${announcementId}|`;

function announcementIsLive(ann: any, now = new Date()) {
  if (!ann?.is_active) return false;
  if (ann.start_date && new Date(ann.start_date) > now) return false;
  // end_date is a calendar date; the alert stays live through the whole of it.
  if (ann.end_date && new Date(`${String(ann.end_date).slice(0, 10)}T23:59:59`) < now) return false;
  return true;
}

function announcementTargets(ann: any, role: string) {
  const roles = ann?.target_roles;
  return !Array.isArray(roles) || roles.length === 0 || roles.includes(role);
}

async function announcementRecipients(ann: any) {
  let query = supabase.from('users').select('id, name, role').eq('status', 'Active');
  const roles = ann?.target_roles;
  if (Array.isArray(roles) && roles.length > 0) query = query.in('role', roles);
  const { data } = await query;
  return data || [];
}

app.get('/make-server-0abfa7cf/announcements', async (c) => {
  try {
    const announcements = await kvStore.getByPrefix('announcement:');
    return c.json({ success: true, data: announcements });
  } catch (error) {
    console.log('Error fetching announcements:', error);
    return c.json({ success: false, error: 'Failed to fetch announcements' }, 500);
  }
});

app.get('/make-server-0abfa7cf/announcements/active', async (c) => {
  try {
    const announcements = await kvStore.getByPrefix('announcement:');
    
    // Filter active announcements
    const now = new Date();
    const activeAnnouncements = announcements.filter((ann: any) => {
      if (!ann.is_active) return false;
      
      // Check start date
      if (ann.start_date && new Date(ann.start_date) > now) return false;
      
      // Check end date
      if (ann.end_date && new Date(ann.end_date) < now) return false;
      
      return true;
    });

    return c.json({ success: true, data: activeAnnouncements });
  } catch (error) {
    console.log('Error fetching active announcements:', error);
    return c.json({ success: false, error: 'Failed to fetch active announcements' }, 500);
  }
});

app.post('/make-server-0abfa7cf/announcements', async (c) => {
  try {
    const body = await c.req.json();
    const announcementId = `announcement:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    const announcementData = {
      id: announcementId,
      title: body.title,
      message: body.message,
      type: body.type || 'info', // 'info', 'warning', 'success', 'urgent'
      is_active: body.isActive !== undefined ? body.isActive : true,
      start_date: body.startDate || null,
      end_date: body.endDate || null,
      target_roles: body.targetRoles || [], // Empty array means all roles
      created_by: body.createdBy,
      // The author is never shown their own urgent alert.
      created_by_id: body.createdById || null,
      created_at: new Date().toISOString(),
    };

    await kvStore.set(announcementId, announcementData);

    // Broadcast first: an urgent alert should pop up on open screens now, not
    // after the push fan-out below has worked through every recipient.
    await broadcastChange('announcements');

    // Fan out a notification to every targeted user (all active users if no roles set)
    if (announcementData.is_active) {
      try {
        const urgent = announcementData.type === 'urgent';
        const recipients = await announcementRecipients(announcementData);
        for (const u of recipients) {
          if (urgent && u.id === announcementData.created_by_id) continue;
          await notifyUser(
            u.id, 'announcement',
            urgent ? `🔴 URGENT: ${announcementData.title}` : announcementData.title,
            announcementData.message,
            urgent ? { urgent: true, tag: `urgent-${announcementId}` } : {},
          );
        }
      } catch (e) {
        console.log('announcement notify fan-out failed:', e);
      }
    }


    return c.json({ success: true, data: announcementData });
  } catch (error) {
    console.log('Error creating announcement:', error);
    return c.json({ success: false, error: 'Failed to create announcement' }, 500);
  }
});

app.put('/make-server-0abfa7cf/announcements/:announcementId', async (c) => {
  try {
    const announcementId = c.req.param('announcementId');
    const body = await c.req.json();

    const existing = await kvStore.get(announcementId);
    if (!existing) {
      return c.json({ success: false, error: 'Announcement not found' }, 404);
    }

    const updatedData = {
      ...existing,
      title: body.title,
      message: body.message,
      type: body.type,
      is_active: body.isActive,
      start_date: body.startDate,
      end_date: body.endDate,
      target_roles: body.targetRoles || [],
      updated_at: new Date().toISOString(),
    };

    await kvStore.set(announcementId, updatedData);
    await broadcastChange('announcements');

    return c.json({ success: true, data: updatedData });
  } catch (error) {
    console.log('Error updating announcement:', error);
    return c.json({ success: false, error: 'Failed to update announcement' }, 500);
  }
});

app.delete('/make-server-0abfa7cf/announcements/:announcementId', async (c) => {
  try {
    const announcementId = c.req.param('announcementId');

    /**
     * Creating an announcement writes two things: the record itself, and one
     * notification per recipient. Deleting only removed the record, so every
     * user kept a bell entry for an announcement that no longer existed —
     * clicking it took them to a page where it was gone.
     *
     * Read it before deleting so its text is still available to match on.
     * Notifications carry no reference to what produced them, so title and
     * message are the only handle there is; two announcements with identical
     * text would clear each other's, which is the right outcome anyway.
     */
    const record = await kvStore.get(announcementId);
    const a = typeof record === 'string' ? JSON.parse(record) : record;

    if (a?.title) {
      try {
        await supabase
          .from('notifications')
          .delete()
          .eq('type', 'announcement')
          // Urgent ones went out with a prefixed title.
          .in('title', [a.title, `🔴 URGENT: ${a.title}`])
          .eq('message', a.message || a.title);
      } catch (e) {
        console.log('Could not clear announcement notifications:', e);
      }
    }

    // Its acknowledgements go with it.
    try {
      const acks = await kvStore.getByPrefix(ackPrefixFor(announcementId));
      const keys = acks
        .filter((k: any) => k?.announcement_id === announcementId && k?.user_id)
        .map((k: any) => ackKey(announcementId, k.user_id));
      if (keys.length) await kvStore.mdel(keys);
    } catch (e) {
      console.log('Could not clear announcement acknowledgements:', e);
    }

    await kvStore.del(announcementId);
    await broadcastChange('announcements');
    await broadcastChange('notifications');

    return c.json({ success: true, message: 'Announcement deleted' });
  } catch (error) {
    console.log('Error deleting announcement:', error);
    return c.json({ success: false, error: 'Failed to delete announcement' }, 500);
  }
});

app.put('/make-server-0abfa7cf/announcements/:announcementId/toggle', async (c) => {
  try {
    const announcementId = c.req.param('announcementId');

    const existing = await kvStore.get(announcementId);
    if (!existing) {
      return c.json({ success: false, error: 'Announcement not found' }, 404);
    }

    const updatedData = {
      ...existing,
      is_active: !existing.is_active,
      updated_at: new Date().toISOString(),
    };

    await kvStore.set(announcementId, updatedData);
    // Switching an urgent alert on must pop it up on open screens.
    await broadcastChange('announcements');
    return c.json({ success: true, data: updatedData });
  } catch (error) {
    console.log('Error toggling announcement:', error);
    return c.json({ success: false, error: 'Failed to toggle announcement' }, 500);
  }
});

// Live urgent alerts aimed at this user that they have not yet acknowledged.
// Oldest first, so they are worked through in the order they were sent.
app.get('/make-server-0abfa7cf/announcements/urgent/pending', async (c) => {
  try {
    const userId = c.req.query('userId') || '';
    if (!userId) return c.json({ success: false, error: 'userId is required' }, 400);

    const { data: me } = await supabase.from('users').select('id, role').eq('id', userId).maybeSingle();
    if (!me) return c.json({ success: true, data: [] });

    const now = new Date();
    const urgent = (await kvStore.getByPrefix('announcement:')).filter((a: any) =>
      a?.type === 'urgent' &&
      announcementIsLive(a, now) &&
      announcementTargets(a, me.role) &&
      a.created_by_id !== userId
    );
    if (urgent.length === 0) return c.json({ success: true, data: [] });

    // mget returns only the rows that exist, in no particular order, so match
    // on the ids stored inside them rather than by position.
    const acked = await kvStore.mget(urgent.map((a: any) => ackKey(a.id, userId)));
    const ackedIds = new Set(acked.filter((k: any) => k?.user_id === userId).map((k: any) => k.announcement_id));
    const pending = urgent
      .filter((a: any) => !ackedIds.has(a.id))
      .sort((a: any, b: any) => String(a.created_at).localeCompare(String(b.created_at)));

    return c.json({ success: true, data: pending });
  } catch (error) {
    console.log('Error fetching pending urgent announcements:', error);
    return c.json({ success: false, error: 'Failed to fetch urgent announcements' }, 500);
  }
});

app.post('/make-server-0abfa7cf/announcements/:announcementId/acknowledge', async (c) => {
  try {
    const announcementId = c.req.param('announcementId');
    const body = await c.req.json();
    const userId = body?.userId;
    if (!userId) return c.json({ success: false, error: 'userId is required' }, 400);

    const ann = await kvStore.get(announcementId);
    if (!ann) return c.json({ success: false, error: 'Announcement not found' }, 404);

    // The name comes from the users table, not the request.
    const { data: me } = await supabase.from('users').select('id, name, role').eq('id', userId).maybeSingle();
    if (!me) return c.json({ success: false, error: 'User not found' }, 404);

    const key = ackKey(announcementId, userId);
    const existing = await kvStore.get(key);
    if (!existing) {
      await kvStore.set(key, {
        announcement_id: announcementId,
        user_id: me.id,
        user_name: me.name,
        role: me.role,
        acknowledged_at: new Date().toISOString(),
      });
      await broadcastChange('announcements');
    }
    return c.json({ success: true });
  } catch (error) {
    console.log('Error acknowledging announcement:', error);
    return c.json({ success: false, error: 'Failed to acknowledge announcement' }, 500);
  }
});

// Who has and hasn't read an urgent alert, for the admin. Both lists A–Z.
app.get('/make-server-0abfa7cf/announcements/:announcementId/acknowledgements', async (c) => {
  try {
    const announcementId = c.req.param('announcementId');
    const ann = await kvStore.get(announcementId);
    if (!ann) return c.json({ success: false, error: 'Announcement not found' }, 404);

    const acks = (await kvStore.getByPrefix(ackPrefixFor(announcementId)))
      .filter((a: any) => a?.announcement_id === announcementId);
    const ackedIds = new Set(acks.map((a: any) => a.user_id));

    const recipients = (await announcementRecipients(ann)).filter((u: any) => u.id !== ann.created_by_id);
    const byName = (a: any, b: any) =>
      String(a.name || a.user_name || '').localeCompare(String(b.name || b.user_name || ''), 'en', { sensitivity: 'base' });

    const acknowledged = acks
      .map((a: any) => ({ user_id: a.user_id, name: a.user_name, role: a.role, acknowledged_at: a.acknowledged_at }))
      .sort(byName);
    const pending = recipients
      .filter((u: any) => !ackedIds.has(u.id))
      .map((u: any) => ({ user_id: u.id, name: u.name, role: u.role }))
      .sort(byName);

    return c.json({ success: true, data: { acknowledged, pending } });
  } catch (error) {
    console.log('Error fetching acknowledgements:', error);
    return c.json({ success: false, error: 'Failed to fetch acknowledgements' }, 500);
  }
});

// ============================================
// CLIENTS ENDPOINTS
// ============================================

app.get('/make-server-0abfa7cf/clients', async (c) => {
  try {
    const data = await selectAll(() => supabase
      .from('clients')
      .select('*')
      .order('name', { ascending: true })
      .order('id', { ascending: true }));

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error fetching clients:', error);
    return c.json({ success: false, error: 'Failed to fetch clients' }, 500);
  }
});

// ============================================
// ACCOUNTING CONTROL
// ============================================

app.get('/make-server-0abfa7cf/accounting-control', async (c) => {
  try {
    const financialYear = c.req.query('financialYear') || '2026-27';
    const { data, error } = await supabase
      .from('accounting_control_items')
      .select('*, clients!accounting_control_items_client_id_fkey(selected_services, discontinued_services, status)')
      .eq('financial_year', financialYear)
      .order('particulars', { ascending: true });
    if (error) throw error;
    const visible = (data || []).filter((item: any) => {
      // Unattached rows are the legacy spreadsheet records whose client-master
      // match is ambiguous. Keep them visible until a person links them.
      if (!item.client_id) return true;
      const services = item.clients?.selected_services || [];
      const stopped = item.clients?.discontinued_services || [];
      return item.clients?.status !== 'Inactive' &&
        services.includes('accountingFees') && !stopped.includes('accountingFees');
    }).map(({ clients: _clients, ...item }: any) => item);
    return c.json({ success: true, data: visible });
  } catch (error) {
    console.log('Error fetching accounting control:', error);
    return c.json({ success: false, error: 'Failed to fetch accounting control' }, 500);
  }
});

/**
 * Bulk update from an Excel sheet. The browser parses the sheet, matches its
 * rows to existing items and sends only what differs; nothing is created or
 * deleted here. Ticks are merged into the one month named in the request.
 */
app.post('/make-server-0abfa7cf/accounting-control/import', async (c) => {
  try {
    const body = await c.req.json();
    const financialYear = String(body.financialYear || '');
    const month = String(body.month || '');
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const startYear = Number(financialYear.slice(0, 4));
    const allowedMonths = new Set([
      ...Array.from({ length: 9 }, (_, index) => `${startYear}-${String(index + 4).padStart(2, '0')}`),
      ...Array.from({ length: 3 }, (_, index) => `${startYear + 1}-${String(index + 1).padStart(2, '0')}`),
    ]);
    if (!/^\d{4}-\d{2}$/.test(financialYear) || !allowedMonths.has(month)) {
      return c.json({ success: false, error: 'A valid financial year and month are required' }, 400);
    }
    if (rows.length === 0 || rows.length > 2000) {
      return c.json({ success: false, error: 'The sheet has no changes to apply' }, 400);
    }

    const ids = [...new Set(rows.map((row: any) => Number(row.id)).filter(Number.isSafeInteger))];
    const { data: existing, error: existingError } = await supabase
      .from('accounting_control_items')
      .select('id, monthly_checks')
      .eq('financial_year', financialYear)
      .in('id', ids);
    if (existingError) throw existingError;
    const current = new Map((existing || []).map((item: any) => [Number(item.id), item]));

    const now = new Date().toISOString();
    const updates: Array<{ id: number; fields: Record<string, any> }> = [];
    for (const row of rows) {
      const item: any = current.get(Number(row.id));
      if (!item) continue;
      const fields: Record<string, any> = {};
      const set = (key: string, column: string) => {
        const value = String(row[key] ?? '').trim();
        if (value) fields[column] = value;
      };
      set('accountType', 'account_type');
      set('reviewFrequency', 'review_frequency');
      set('responsiblePerson', 'responsible_person');
      set('remarks', 'remarks');
      const ticks: Record<string, boolean> = {};
      for (const field of ['sales', 'purchase', 'bank', 'suspense']) {
        if (typeof row.ticks?.[field] === 'boolean') ticks[field] = row.ticks[field];
      }
      if (Object.keys(ticks).length) {
        const checks = item.monthly_checks || {};
        fields.monthly_checks = { ...checks, [month]: { ...(checks[month] || {}), ...ticks } };
        // Keep the item current in case the sheet lists the same client twice.
        item.monthly_checks = fields.monthly_checks;
      }
      if (Object.keys(fields).length) updates.push({ id: Number(row.id), fields: { ...fields, updated_at: now } });
    }

    for (let start = 0; start < updates.length; start += 20) {
      const results = await Promise.all(updates.slice(start, start + 20).map(update => supabase
        .from('accounting_control_items')
        .update(update.fields)
        .eq('id', update.id)));
      const failed = results.find(result => result.error);
      if (failed?.error) throw failed.error;
    }

    console.log(`Accounting Excel import: ${updates.length} rows updated for ${month}`);
    await broadcastChange('accounting');
    return c.json({ success: true, data: { updated: updates.length } });
  } catch (error) {
    console.log('Error importing accounting control:', error);
    return c.json({ success: false, error: 'Failed to update accounting records from Excel' }, 500);
  }
});

app.put('/make-server-0abfa7cf/accounting-control/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const body = await c.req.json();
    const updates: Record<string, any> = { updated_at: new Date().toISOString() };
    for (const field of ['sales', 'purchase', 'bank', 'suspense']) {
      if (body[field] !== undefined) updates[field] = Boolean(body[field]);
    }
    if (body.remarks !== undefined) updates.remarks = String(body.remarks || '').trim();
    if (body.responsiblePerson !== undefined) {
      const person = String(body.responsiblePerson || '').trim();
      if (!person) return c.json({ success: false, error: 'Responsible person cannot be empty' }, 400);
      updates.responsible_person = person;
    }

    if (body.month !== undefined || body.field !== undefined || body.value !== undefined) {
      const month = String(body.month || '');
      const field = String(body.field || '');
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !['sales', 'purchase', 'bank', 'suspense'].includes(field)) {
        return c.json({ success: false, error: 'Invalid accounting month update' }, 400);
      }

      const { data: current, error: currentError } = await supabase
        .from('accounting_control_items')
        .select('financial_year')
        .eq('id', id)
        .single();
      if (currentError) throw currentError;

      const [startYearText, endYearText] = String(current.financial_year || '').split('-');
      const startYear = Number(startYearText);
      const endYear = endYearText?.length === 2
        ? Number(`${String(startYear).slice(0, 2)}${endYearText}`)
        : Number(endYearText);
      const allowedMonths = new Set([
        ...Array.from({ length: 9 }, (_, index) => `${startYear}-${String(index + 4).padStart(2, '0')}`),
        ...Array.from({ length: 3 }, (_, index) => `${endYear}-${String(index + 1).padStart(2, '0')}`),
      ]);
      if (!allowedMonths.has(month)) {
        return c.json({ success: false, error: 'Month is outside this financial year' }, 400);
      }

      const { data, error } = await supabase.rpc('set_accounting_monthly_check', {
        p_item_id: Number(id),
        p_month: month,
        p_field: field,
        p_value: Boolean(body.value),
      });
      if (error) throw error;
      await broadcastChange('accounting');
      return c.json({ success: true, data: Array.isArray(data) ? data[0] : data });
    }

    const { data, error } = await supabase
      .from('accounting_control_items')
      .update(updates)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    await broadcastChange('accounting');
    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error updating accounting control:', error);
    return c.json({ success: false, error: 'Failed to update accounting control' }, 500);
  }
});

/**
 * The client form's field names, mapped to their columns.
 *
 * Both directions of this were broken. The create endpoint listed five fields by
 * hand and read `body.gst` while the form sends `gstin`, so PAN, firm name, GSTIN
 * and all nine fee amounts were silently discarded on every new client. The
 * update endpoint passed the request body straight to Postgres, which has no
 * `firmName` or `itrFees` column, so editing a client failed outright.
 */
const CLIENT_SERVICE_KEYS = ['itrFees', 'gstFees', 'gstAnnualReturnFees', 'accountingFees', 'auditFees',
  'companyActFees', 'tdsFees', 'pfEsicPtLabourFees', 'consultancyFees'] as const;

const CLIENT_SERVICE_COLUMNS: Record<string, string> = {
  itrFees: 'itr_fees', gstFees: 'gst_fees', gstAnnualReturnFees: 'gst_annual_return_fees',
  accountingFees: 'accounting_fees', auditFees: 'audit_fees', companyActFees: 'company_act_fees',
  tdsFees: 'tds_fees', pfEsicPtLabourFees: 'pf_esic_pt_labour_fees', consultancyFees: 'consultancy_fees',
};

const CLIENT_COLUMNS: Record<string, string> = {
  selectedServices: 'selected_services',
  discontinuedServices: 'discontinued_services',
  serviceDiscontinuedAt: 'service_discontinued_at',
  name: 'name',
  firmName: 'firm_name',
  fileNumber: 'file_number',
  industry: 'industry',
  pan: 'pan',
  contact: 'contact',
  mobileNumber: 'mobile_number',
  email: 'email',
  emailId: 'email_id',
  status: 'status',
  clientType: 'client_type',
  itrApplicable: 'itr_applicable',
  itrFees: 'itr_fees',
  gstFees: 'gst_fees',
  gstAnnualReturnFees: 'gst_annual_return_fees',
  accountingFees: 'accounting_fees',
  auditFees: 'audit_fees',
  companyActFees: 'company_act_fees',
  tdsFees: 'tds_fees',
  pfEsicPtLabourFees: 'pf_esic_pt_labour_fees',
  consultancyFees: 'consultancy_fees',
  totalFees: 'total_fees',
  panMissingReason: 'pan_missing_reason',
};

/** Uppercased, with spaces removed and an empty string becoming NULL so the partial
 *  unique index on PAN treats "not recorded" as absent rather than as a value. */
function normaliseCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/g, '').toUpperCase();
  return trimmed || null;
}

function toClientRow(body: Record<string, any>) {
  const row: Record<string, any> = {};
  for (const [field, column] of Object.entries(CLIENT_COLUMNS)) {
    if (body[field] !== undefined) row[column] = body[field];
  }
  if ('pan' in row) row.pan = normaliseCode(row.pan);
  // The form calls it gstin; the column is the legacy `gst`. Kept as a mirror of
  // the primary registration — client_gst_registrations is the source of truth.
  const gstin = body.gstin ?? body.gst;
  if (gstin !== undefined) row.gst = normaliseCode(gstin);
  return row;
}

// ============================================
// CLIENT IDENTITY
// ============================================
// PAN is who a client is. The client master once held 1264 rows for 810 clients
// because records arrived without one and nothing else was compared, so every
// write that could create a second copy of someone goes through these checks.
//
//   blocked   a PAN that is not a PAN, a PAN or GSTIN that belongs to another client
//   required  a reason, when there is no PAN (see add-client-identity-rules.sql)
//   warned    the same phone or email, or a name close to an existing client's —
//             families share numbers and names repeat, so a person decides, and
//             sends confirmNotDuplicate to go ahead

const PAN_FORMAT = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const GSTIN_FORMAT = /^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]{3}$/;
const PAN_MISSING_REASONS = ['PAN awaited from client', 'Client has no PAN', 'Foreign / non-resident entity'];

type IdentityError = { status: 400 | 409; body: Record<string, unknown> };

/** Settles PAN, reason and GSTIN on `row`, or says why the write cannot happen. */
async function checkClientIdentity(row: Record<string, any>, clientId?: string): Promise<IdentityError | null> {
  const allowedServices = [...CLIENT_SERVICE_KEYS];
  if ('selected_services' in row) {
    const services = row.selected_services;
    if (!Array.isArray(services) || services.some(s => !allowedServices.includes(s))) {
      return { status: 400, body: { success: false, error: 'Invalid service selection' } };
    }
    if (services.some(s => s === 'gstFees' || s === 'gstAnnualReturnFees')) {
      let gstin = row.gst;
      if (gstin === undefined && clientId) {
        const { data, error } = await supabase.from('clients').select('gst').eq('id', clientId).single();
        if (error) throw error;
        gstin = data.gst;
      }
      if (!GSTIN_FORMAT.test(gstin || '')) {
        return { status: 400, body: { success: false, error: 'Enter a valid GSTIN for the selected GST service' } };
      }
    }
  }
  if ('discontinued_services' in row &&
      (!Array.isArray(row.discontinued_services) || row.discontinued_services.some((s: any) => !allowedServices.includes(s)))) {
    return { status: 400, body: { success: false, error: 'Invalid discontinued service selection' } };
  }
  if (row.pan) {
    if (!PAN_FORMAT.test(row.pan)) {
      return { status: 400, body: { success: false, code: 'INVALID_PAN', error: `"${row.pan}" is not a valid PAN. A PAN is 10 characters, like ABCDE1234F.` } };
    }
    let query = supabase.from('clients').select('id, name').eq('pan', row.pan);
    if (clientId) query = query.neq('id', clientId);
    const { data: clash } = await query.maybeSingle();
    if (clash) {
      return { status: 409, body: { success: false, code: 'PAN_EXISTS', error: `PAN ${row.pan} already belongs to ${clash.name}`, existingClientId: clash.id, existingClientName: clash.name } };
    }
    row.pan_missing_reason = null;
  } else if ('pan' in row || !clientId) {
    // No PAN, on a new client or one whose PAN is being cleared. A form states why;
    // the quick paths (an inquiry converted, a client added from a task) cannot
    // know, and "awaited" is the honest default for them.
    const reason = row.pan_missing_reason || 'PAN awaited from client';
    if (!PAN_MISSING_REASONS.includes(reason)) {
      return { status: 400, body: { success: false, code: 'INVALID_PAN_REASON', error: `Choose why this client has no PAN: ${PAN_MISSING_REASONS.join(', ')}` } };
    }
    row.pan_missing_reason = reason;
  }

  if (row.gst && GSTIN_FORMAT.test(row.gst)) {
    let owned = supabase.from('clients').select('id, name').eq('gst', row.gst).limit(1);
    if (clientId) owned = owned.neq('id', clientId);
    const [{ data: sameGst }, { data: reg }] = await Promise.all([
      owned,
      supabase.from('client_gst_registrations').select('client_id, clients ( id, name )')
        .eq('gstin', row.gst).neq('status', 'Cancelled').maybeSingle(),
    ]);
    const other = (reg && reg.client_id !== clientId && (reg as any).clients) || sameGst?.[0];
    if (other) {
      return { status: 409, body: { success: false, code: 'GSTIN_EXISTS', error: `GSTIN ${row.gst} already belongs to ${other.name}`, existingClientId: other.id, existingClientName: other.name } };
    }
  }
  return null;
}

const NAME_NOISE = new Set(['MR', 'MRS', 'MS', 'DR', 'M', 'S', 'PVT', 'PRIVATE', 'LTD', 'LIMITED', 'LIMTED', 'LLP', 'CO', 'AND', 'THE', 'OF', 'IN', 'PARTNER', 'BHAI', 'BEN', 'BAHEN']);

/**
 * How a name sounds, so spellings of one name compare equal.
 *
 * Names here are written from speech, so the same person arrives as SANJEEV and
 * Sanjiv, UPADHYAY and UPADYAY, KASHIA and KASHIYA. Plain edit distance put
 * SANJEEV/SANJIV at 0.846 and let the duplicate through; folding the spellings
 * that sound alike first makes them identical. Case never matters — everything
 * is uppercased before it gets here.
 */
function soundKey(word: string): string {
  return word
    .replace(/CHH/g, 'CH').replace(/PH/g, 'F').replace(/([CTDBKGS])H/g, '$1')
    .replace(/W/g, 'V').replace(/Z/g, 'J').replace(/Q/g, 'K')
    .replace(/EE/g, 'I').replace(/OO/g, 'U').replace(/Y/g, 'I')
    .replace(/(.)\1+/g, '$1');
}

/** The words that identify a name: brackets, punctuation and titles removed. */
function nameWords(name: string): string[] {
  return (name || '').toUpperCase().replace(/\(.*?\)/g, ' ').replace(/[^A-Z ]/g, ' ')
    .split(/\s+/).filter(w => w.length > 1 && !NAME_NOISE.has(w));
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** "Sanjiv Mishra" and "SANJEEV MISHRA (PARTNER IN …)"; "Suman Rajiv Mishra" inside "Suman Rajiv Kumar Mishra". */
function namesLookAlike(a: string, b: string): boolean {
  const wa = nameWords(a).map(soundKey), wb = nameWords(b).map(soundKey);
  const ja = wa.join(''), jb = wb.join('');
  if (ja.length < 4 || jb.length < 4) return false;
  if (ja === jb) return true;
  if (1 - editDistance(ja, jb) / Math.max(ja.length, jb.length) >= 0.85) return true;
  // The shorter name's words all inside the longer one: "SUMAN RAJIV MISHRA" in
  // "SUMAN RAJIV KUMAR MISHRA", "SACHIN DEVISAHAY ARYA" in "ARYA SACHINBHAI DEVISAHAY".
  // The given name has to line up, directly or surname-first; without that a
  // wife's full name, which carries her husband's, would flag him —
  // "URVI PRIYESH PATEL" is not "PRIYESH PATEL".
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  if (short.length < 2) return false;
  // One letter out is a spelling (KACHIA/KASIA), but only with the ends intact —
  // SHIVANG and SHIVANI are different people.
  const same = (w = '', u = '') => !!w && !!u && (u === w || (w.length >= 4 && u.startsWith(w)) ||
    (w.length >= 5 && u.length >= 5 && w[0] === u[0] && w[w.length - 1] === u[u.length - 1] && editDistance(w, u) <= 1));
  const last = short[short.length - 1];
  const givenLinesUp = same(short[0], long[0]) ||
    (same(short[0], long[1]) && same(short[1], long[0])) ||
    (same(last, long[0]) && same(short[0], long[1])) ||
    (same(short[0], long[long.length - 1]) && same(short[1], long[0]));
  return givenLinesUp && short.every(w => long.some(u => same(w, u)));
}

const phonesIn = (...values: unknown[]) =>
  new Set(values.join(' ').replace(/[\s-]/g, '').match(/[6-9][0-9]{9}/g) || []);
const emailsIn = (...values: unknown[]) =>
  new Set((values.join(' ').toLowerCase().match(/[\w.+-]+@[\w-]+\.[\w.]+/g) || []));

/** Existing clients this one may well be, strongest match first. */
async function findPossibleDuplicates(row: Record<string, any>, clientId?: string) {
  const all = await selectAll(() => supabase.from('clients')
    .select('id, name, firm_name, pan, gst, contact, mobile_number, email, email_id, client_type')
    .order('id', { ascending: true }));

  // A number or address on many records is the office's or a family's, and says
  // nothing about who this client is.
  const phoneUse = new Map<string, number>();
  const emailUse = new Map<string, number>();
  for (const c of all) {
    phonesIn(c.contact, c.mobile_number).forEach(p => phoneUse.set(p, (phoneUse.get(p) || 0) + 1));
    emailsIn(c.email, c.email_id).forEach(e => emailUse.set(e, (emailUse.get(e) || 0) + 1));
  }
  const myPhones = [...phonesIn(row.contact, row.mobile_number)].filter(p => (phoneUse.get(p) || 0) <= 3);
  const myEmails = [...emailsIn(row.email, row.email_id)].filter(e => (emailUse.get(e) || 0) <= 3);

  const matches = [];
  for (const c of all) {
    if (c.id === clientId) continue;
    // Two different PANs are two different taxpayers, however alike the names.
    if (row.pan && c.pan && row.pan !== c.pan) continue;
    const reasons: string[] = [];
    if (namesLookAlike(row.name, c.name) || (c.firm_name && namesLookAlike(row.name, c.firm_name))) reasons.push('Similar name');
    const theirPhones = phonesIn(c.contact, c.mobile_number);
    if (myPhones.some(p => theirPhones.has(p))) reasons.push('Same phone number');
    const theirEmails = emailsIn(c.email, c.email_id);
    if (myEmails.some(e => theirEmails.has(e))) reasons.push('Same email');
    if (reasons.length) {
      matches.push({ id: c.id, name: c.name, pan: c.pan, gstin: c.gst, contact: c.contact || c.mobile_number, clientType: c.client_type, reasons });
    }
  }
  return matches.sort((a, b) => b.reasons.length - a.reasons.length).slice(0, 5);
}

const duplicateWarning = (duplicates: unknown[]) => ({
  success: false,
  code: 'POSSIBLE_DUPLICATE',
  error: 'This looks like a client you already have',
  duplicates,
});

const CLIENT_APPROVAL_ACTIONS = ['client.create', 'client.update', 'client.services'];

function sameServices(a: unknown, b: unknown) {
  const left = Array.isArray(a) ? [...new Set(a)].sort() : [];
  const right = Array.isArray(b) ? [...new Set(b)].sort() : [];
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Every newly selected service needs an agreed annual fee before approval. */
function missingServiceFees(row: Record<string, any>, previousServices: string[] = []) {
  const selected: string[] = Array.isArray(row.selected_services) ? row.selected_services : [];
  const before = new Set(previousServices);
  return selected.filter(key => !before.has(key) && !(Number(row[CLIENT_SERVICE_COLUMNS[key]]) > 0));
}

/** Preserve discontinuation history while making selected_services the live membership. */
function applyServiceLifecycle(row: Record<string, any>, current: Record<string, any>) {
  const before = new Set<string>(current.selected_services || []);
  const after = new Set<string>(row.selected_services || []);
  const stopped = new Set<string>(current.discontinued_services || []);
  const dates = { ...(current.service_discontinued_at || {}) };
  const now = new Date().toISOString();

  for (const key of before) {
    if (!after.has(key)) {
      stopped.add(key);
      if (!dates[key]) dates[key] = now;
    }
  }
  for (const key of after) {
    stopped.delete(key);
    delete dates[key];
  }
  row.discontinued_services = [...stopped].sort();
  row.service_discontinued_at = dates;
}

/** Read an active user from the database; browser-supplied names and roles are never trusted. */
async function activeActor(actorId: unknown) {
  if (!actorId || typeof actorId !== 'string') return null;
  const { data } = await supabase.from('users').select('id, name, email, role, status')
    .eq('id', actorId).eq('status', 'Active').maybeSingle();
  return data || null;
}

async function clientApprovalRule(actionKey: string) {
  const { data, error } = await supabase.from('approval_routing_rules').select('*')
    .eq('action_key', actionKey).maybeSingle();
  if (error) throw error;
  return data;
}

async function queueClientApproval(actionKey: string, row: Record<string, any>, actor: any, options: {
  entityId?: string | null;
  baseUpdatedAt?: string | null;
  previousPayload?: Record<string, any> | null;
  context?: Record<string, any> | null;
}) {
  // Admins maintain the client master and may correct existing records
  // immediately. New clients still follow the configured approval route.
  if (actionKey === 'client.update' && isAdminRole(actor?.role)) return { bypass: true };

  const rule = await clientApprovalRule(actionKey);
  if (!rule) {
    return { error: { status: 503, body: { success: false, code: 'APPROVALS_NOT_CONFIGURED', error: 'Client approvals are not configured. Ask an admin to run the approval migration.' } } };
  }
  if (!rule.enabled) return { bypass: true };
  if (!rule.approver_id) {
    return { error: { status: 409, body: { success: false, code: 'APPROVER_REQUIRED', error: 'No approver is assigned for this client action. Ask an admin to choose one in Settings.' } } };
  }
  const approver = await activeActor(rule.approver_id);
  if (!approver || !isPrivileged(approver.role)) {
    return { error: { status: 409, body: { success: false, code: 'APPROVER_UNAVAILABLE', error: 'The assigned approver is inactive or no longer has approval access. Ask an admin to update the route.' } } };
  }

  const request = {
    id: `approval:${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
    action_key: actionKey,
    entity_type: 'client',
    entity_id: options.entityId || null,
    entity_name: row.name || 'Client',
    payload: row,
    previous_payload: options.previousPayload || null,
    approval_context: options.context || null,
    base_updated_at: options.baseUpdatedAt || null,
    requested_by_id: actor.id,
    requested_by_name: actor.name,
    approver_id: approver.id,
    approver_name: approver.name,
    status: 'Pending',
  };
  const { data, error } = await supabase.from('approval_requests').insert([request]).select().single();
  if (error) throw error;
  const requestedAction = actionKey === 'client.create' ? 'add'
    : actionKey === 'client.services' ? 'change services for' : 'update';
  await notifyUser(approver.id, 'client-approval', 'Client change awaiting your approval',
    `${actor.name} requested: ${requestedAction} ${request.entity_name}`);
  await broadcastChange('client-approvals');
  return { data };
}

// Admin-owned routing. Each action is independent, so changing the approver for
// client edits does not unexpectedly move new-client approvals as well.
app.get('/make-server-0abfa7cf/approval-settings', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!actor || !isAdminRole(actor.role)) return c.json({ success: false, error: 'Only an active admin can manage approval routing' }, 403);
    const { data, error } = await supabase.from('approval_routing_rules').select('*').order('label');
    if (error) throw error;
    return c.json({ success: true, data: data || [] });
  } catch (error) {
    return c.json({ success: false, error: 'Failed to load approval settings', details: String(error) }, 500);
  }
});

app.put('/make-server-0abfa7cf/approval-settings/:actionKey', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!actor || !isAdminRole(actor.role)) return c.json({ success: false, error: 'Only an active admin can manage approval routing' }, 403);
    const actionKey = decodeURIComponent(c.req.param('actionKey'));
    if (!CLIENT_APPROVAL_ACTIONS.includes(actionKey)) return c.json({ success: false, error: 'Unknown approval action' }, 400);
    const body = await c.req.json();
    let approver: any = null;
    if (body.enabled !== false) {
      approver = await activeActor(body.approverId);
      if (!approver || !isPrivileged(approver.role)) {
        return c.json({ success: false, error: 'Choose an active admin, partner or director as approver' }, 400);
      }
    } else if (body.approverId) {
      approver = await activeActor(body.approverId);
    }
    const label = actionKey === 'client.create' ? 'Add a client'
      : actionKey === 'client.services' ? 'Change client services' : 'Update client details';
    const row = {
      action_key: actionKey, label, enabled: body.enabled !== false,
      approver_id: approver?.id || body.approverId || null,
      approver_name: approver?.name || null,
      updated_by_id: actor.id, updated_at: new Date().toISOString(),
    };
    const { data, error } = await supabase.from('approval_routing_rules').upsert(row).select().single();
    if (error) throw error;
    await broadcastChange('approval-settings');
    return c.json({ success: true, data });
  } catch (error) {
    return c.json({ success: false, error: 'Failed to save approval settings', details: String(error) }, 500);
  }
});

app.get('/make-server-0abfa7cf/client-approvals', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!actor || !isPrivileged(actor.role)) return c.json({ success: false, error: 'Approval access is required' }, 403);
    let query = supabase.from('approval_requests').select('*').eq('entity_type', 'client')
      .eq('status', c.req.query('status') || 'Pending').order('requested_at', { ascending: true });
    if (!isAdminRole(actor.role)) query = query.eq('approver_id', actor.id);
    const { data, error } = await query;
    if (error) throw error;
    return c.json({ success: true, data: data || [] });
  } catch (error) {
    return c.json({ success: false, error: 'Failed to load client approvals', details: String(error) }, 500);
  }
});

app.post('/make-server-0abfa7cf/client-approvals/:requestId/decision', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!actor || !isPrivileged(actor.role)) return c.json({ success: false, error: 'Approval access is required' }, 403);
    const body = await c.req.json();
    if (!['Approved', 'Rejected'].includes(body.decision)) return c.json({ success: false, error: 'Decision must be Approved or Rejected' }, 400);
    const { data: request, error: requestError } = await supabase.from('approval_requests').select('*')
      .eq('id', c.req.param('requestId')).maybeSingle();
    if (requestError) throw requestError;
    if (!request) return c.json({ success: false, error: 'Approval request not found' }, 404);
    if (request.status !== 'Pending') return c.json({ success: false, error: `This request is already ${request.status.toLowerCase()}` }, 409);
    if (!isAdminRole(actor.role) && request.approver_id !== actor.id) return c.json({ success: false, error: 'This request is assigned to another approver' }, 403);

    if (body.decision === 'Approved') {
      const row = { ...(request.payload || {}) };
      const isExistingClient = request.action_key === 'client.update' || request.action_key === 'client.services';
      const invalid = await checkClientIdentity(row, isExistingClient ? request.entity_id : undefined);
      if (invalid) return c.json(invalid.body, invalid.status);
      if (request.action_key === 'client.create') {
        const { error } = await supabase.from('clients').insert([row]);
        if (error) throw error;
        if (request.approval_context?.inquiryId) {
          await supabase.from('client_inquiries').update({
            status: 'Converted to Client', reviewed_by: actor.name, reviewed_by_id: actor.id,
          }).eq('id', request.approval_context.inquiryId);
        }
      } else {
        const { data: current, error: currentError } = await supabase.from('clients').select('updated_at')
          .eq('id', request.entity_id).maybeSingle();
        if (currentError) throw currentError;
        if (!current) return c.json({ success: false, error: 'The client no longer exists' }, 409);
        if (request.base_updated_at && current.updated_at !== request.base_updated_at) {
          return c.json({ success: false, code: 'STALE_APPROVAL', error: 'The client changed after this request was submitted. Reject it and ask for a fresh update.' }, 409);
        }
        const { error } = await supabase.from('clients').update(row).eq('id', request.entity_id);
        if (error) throw error;
      }
    }

    const { data, error } = await supabase.from('approval_requests').update({
      status: body.decision, reviewed_by_id: actor.id, reviewed_by_name: actor.name,
      review_note: String(body.note || '').trim() || null, reviewed_at: new Date().toISOString(),
    }).eq('id', request.id).eq('status', 'Pending').select().single();
    if (error) throw error;
    await notifyUser(request.requested_by_id, 'client-approval', `Client change ${body.decision.toLowerCase()}`,
      `${request.entity_name}${body.note ? ` — ${String(body.note).trim()}` : ''}`);
    const topics = request.action_key === 'client.services'
      ? ['client-approvals', 'clients', 'accounting', 'gst', 'itr', 'billing']
      : ['client-approvals', 'clients'];
    await Promise.all(topics.map(broadcastChange));
    return c.json({ success: true, data });
  } catch (error) {
    return c.json({ success: false, error: 'Failed to review client change', details: String(error) }, 500);
  }
});

app.post('/make-server-0abfa7cf/clients', async (c) => {
  try {
    const body = await c.req.json();
    const actor = await activeActor(c.req.query('actedById'));
    if (!actor) return c.json({ success: false, error: 'Sign in again before adding a client' }, 401);
    if (!body.name) {
      return c.json({ success: false, error: 'Client name is required' }, 400);
    }

    const row = toClientRow(body);

    const missingFees = missingServiceFees(row);
    if (missingFees.length) {
      return c.json({ success: false, code: 'SERVICE_FEE_REQUIRED',
        error: 'Enter an annual fee greater than zero for every selected service', services: missingFees }, 400);
    }

    const invalid = await checkClientIdentity(row);
    if (invalid) return c.json(invalid.body, invalid.status);

    if (body.confirmNotDuplicate !== true) {
      const duplicates = await findPossibleDuplicates(row);
      if (duplicates.length) return c.json(duplicateWarning(duplicates), 409);
    }

    row.id = `client:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    row.status = row.status || 'Active';

    const queued = await queueClientApproval('client.create', row, actor, { context: body.approvalContext });
    if (queued.error) return c.json(queued.error.body, queued.error.status);
    if (!queued.bypass) return c.json({ success: true, pendingApproval: true, data: queued.data });

    const { data, error } = await supabase.from('clients').insert([row]).select().single();
    if (error) throw error;

    if (body.approvalContext?.inquiryId) {
      await supabase.from('client_inquiries').update({ status: 'Converted to Client' })
        .eq('id', body.approvalContext.inquiryId);
    }

    await broadcastChange('clients');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error creating client:', error);
    return c.json({ success: false, error: 'Failed to create client', details: String(error) }, 500);
  }
});

app.delete('/make-server-0abfa7cf/clients/:clientId', async (c) => {
  try {
    const actorId = c.req.query('actedById');
    if (!actorId) return c.json({ success: false, error: 'Only an admin can delete clients' }, 403);
    const { data: actor, error: actorError } = await supabase.from('users')
      .select('role, status, password').eq('id', actorId).maybeSingle();
    if (actorError) throw actorError;
    if (!actor || !isAdminRole(actor.role) || actor.status !== 'Active') {
      return c.json({ success: false, error: 'Only an active admin can delete clients' }, 403);
    }
    // A client-supplied actor ID alone is not proof of identity. Require the
    // admin's password before this destructive action; never log or return it.
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.password !== 'string' || !body.password ||
        !await verifyPassword(body.password, actor.password)) {
      return c.json({ success: false, error: 'Incorrect admin password' }, 403);
    }
    const { data, error } = await supabase.from('clients').delete()
      .eq('id', c.req.param('clientId')).select('id').maybeSingle();
    if (error) {
      if (error.code === '23503') {
        return c.json({ success: false, error: 'This client has linked records that prevent deletion' }, 409);
      }
      throw error;
    }
    if (!data) return c.json({ success: false, error: 'Client not found' }, 404);
    await Promise.all(['clients', 'gst', 'itr', 'discussions', 'billing'].map(broadcastChange));
    return c.json({ success: true });
  } catch (error) {
    console.log('Error deleting client:', error);
    return c.json({ success: false, error: 'Failed to delete client' }, 500);
  }
});

app.put('/make-server-0abfa7cf/clients/:clientId', async (c) => {
  try {
    const clientId = c.req.param('clientId');
    const body = await c.req.json();
    const actor = await activeActor(c.req.query('actedById'));
    if (!actor) return c.json({ success: false, error: 'Sign in again before updating a client' }, 401);
    const row = toClientRow(body);

    const { data: current, error: currentError } = await supabase
      .from('clients').select('*').eq('id', clientId).maybeSingle();
    if (currentError) throw currentError;
    if (!current) return c.json({ success: false, error: 'Client not found' }, 404);

    const selectedServicesChanged = 'selected_services' in row &&
      !sameServices(row.selected_services, current.selected_services);
    const discontinuationChanged = 'discontinued_services' in row &&
      !sameServices(row.discontinued_services, current.discontinued_services);
    const serviceChanged = selectedServicesChanged || discontinuationChanged;
    if (serviceChanged) {
      if (selectedServicesChanged) {
        const missingFees = missingServiceFees(row, current.selected_services || []);
        if (missingFees.length) {
          return c.json({ success: false, code: 'SERVICE_FEE_REQUIRED',
            error: 'Enter an annual fee greater than zero for every newly selected service', services: missingFees }, 400);
        }
        applyServiceLifecycle(row, current);
      }
    }

    const invalid = await checkClientIdentity(row, clientId);
    if (invalid) return c.json(invalid.body, invalid.status);

    // Only an edit to who the client is can make them look like someone else.
    // Changing a fee must not raise a warning about a namesake.
    // Phones and emails are compared as sets: the edit form puts the mobile number
    // into the contact field, which moves a value without changing it.
    const merged = { ...current, ...row };
    const newValues = (found: Set<string>, before: Set<string>) => [...found].some(v => !before.has(v));
    const identityChanged =
      ['name', 'pan', 'gst'].some(k => k in row && (row[k] || null) !== (current[k] || null)) ||
      newValues(phonesIn(merged.contact, merged.mobile_number), phonesIn(current.contact, current.mobile_number)) ||
      newValues(emailsIn(merged.email, merged.email_id), emailsIn(current.email, current.email_id));
    if (identityChanged && body.confirmNotDuplicate !== true) {
      const duplicates = await findPossibleDuplicates(merged, clientId);
      if (duplicates.length) return c.json(duplicateWarning(duplicates), 409);
    }

    const queued = await queueClientApproval(serviceChanged ? 'client.services' : 'client.update', row, actor, {
      entityId: clientId, baseUpdatedAt: current.updated_at, previousPayload: current,
    });
    if (queued.error) return c.json(queued.error.body, queued.error.status);
    if (!queued.bypass) return c.json({ success: true, pendingApproval: true, data: queued.data });

    const { data, error } = await supabase
      .from('clients')
      .update(row)
      .eq('id', clientId)
      .select()
      .single();

    if (error) throw error;

    await broadcastChange('clients');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error updating client:', error);
    return c.json({ success: false, error: 'Failed to update client', details: String(error) }, 500);
  }
});

// ============================================
// PERSONAL TO-DO LIST
// ============================================
// One private list per person. See supabase/sql/add-personal-todos.sql for why
// this is neither a task nor a calendar event.
//
// Every handler here is scoped to one owner. That is the same trust model as the
// rest of this server — the browser holds the anon key and the function is what
// enforces the boundary — but it is worth being deliberate about: a list nobody
// else can see is the whole reason anyone writes an honest one.

/**
 * One person's working list.
 *
 * Returns everything still open plus anything they ticked recently, and lets the
 * browser decide which of those counts as "today". The client is the only side
 * that knows the owner's local date; the server sitting in UTC would clear a
 * ticked item at half past five in the morning.
 */
app.get('/make-server-0abfa7cf/todos', async (c) => {
  try {
    const userId = c.req.query('userId');
    if (!userId) return c.json({ success: false, error: 'userId is required' }, 400);

    // A week of ticked items is more than the panel shows, but it means the
    // browser can pick its own day boundary without another round trip.
    const since = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);

    const { data, error } = await supabase
      .from('personal_todos')
      .select('*')
      .eq('user_id', userId)
      .or(`done.eq.false,done_on.gte.${since}`)
      .order('position', { ascending: true })
      .order('created_at', { ascending: true });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching to-dos:', error);
    return c.json({ success: false, error: 'Failed to fetch your list', details: String(error) }, 500);
  }
});

/**
 * The archive: everything this person has ever ticked off, oldest days behind
 * newest ones.
 *
 * The panel on the dashboard is deliberately short — it clears at the end of the
 * day so the list stays a list and not a ledger. But the rows never go anywhere,
 * and "what did I get through last Tuesday" is a real question, most often asked
 * when somebody is writing up their week or being asked what happened to a job.
 * This is the same table read the long way round.
 *
 * Paged by DAY, not by row. A page that ended halfway through a Tuesday would
 * show four of that day's nine items, and the reader would have no way of
 * knowing the other five existed — an archive that quietly omits things is worse
 * than no archive. So a partial day at the bottom of a page is dropped and
 * re-fetched whole on the next one.
 */
app.get('/make-server-0abfa7cf/todos/archive', async (c) => {
  try {
    const userId = c.req.query('userId');
    if (!userId) return c.json({ success: false, error: 'userId is required' }, 400);

    // Exclusive: 'give me the days before this one'. The client hands back what
    // the previous page reported, so paging never depends on row counts lining up.
    const before = c.req.query('before');
    const search = (c.req.query('q') || '').trim();
    // A reporting window, both ends inclusive, independent of the paging cursor
    // above — the report asks for a month and then pages within it.
    const from = c.req.query('from');
    const to = c.req.query('to');

    // Enough rows for several days at a time. Searching is matched in the
    // database rather than in the browser, so a hit on something ticked months
    // ago is found without the reader first having to page down to it.
    const LIMIT = 200;

    let query = supabase
      .from('personal_todos')
      .select('*')
      .eq('user_id', userId)
      .eq('done', true);

    if (from) query = query.gte('done_on', from);
    if (to) query = query.lte('done_on', to);
    if (before) query = query.lt('done_on', before);
    if (search) query = query.ilike('body', `%${search}%`);

    const { data, error } = await query
      .order('done_on', { ascending: false })
      .order('done_at', { ascending: false })
      .limit(LIMIT);

    if (error) throw error;

    const rows = data || [];
    const full = rows.length === LIMIT;
    const oldestDay = rows.length ? rows[rows.length - 1].done_on : null;
    const days = new Set(rows.map((r: any) => r.done_on));

    // Only trim when there is another day above it to fall back on. A single day
    // holding the entire page is returned as-is: cutting it would leave the
    // reader with nothing and the next page asking for the same thing forever.
    const trim = full && days.size > 1;
    const items = trim ? rows.filter((r: any) => r.done_on !== oldestDay) : rows;

    return c.json({
      success: true,
      data: items,
      // Where the next page starts, as an exclusive upper bound. A trimmed day
      // is asked for again in full — hence the day AFTER it, so that
      // `done_on < nextBefore` still takes it in.
      nextBefore: full ? (trim ? dayAfter(oldestDay) : oldestDay) : null,
      hasMore: full,
    });
  } catch (error) {
    console.log('Error fetching the to-do archive:', error);
    return c.json({ success: false, error: 'Failed to load your archive', details: String(error) }, 500);
  }
});

/** The calendar day after a YYYY-MM-DD. Used as an exclusive bound that still
 *  includes the given day. */
function dayAfter(day: string | null) {
  if (!day) return null;
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Add a line. It goes to the bottom, under whatever is already waiting. */
app.post('/make-server-0abfa7cf/todos', async (c) => {
  try {
    const body = await c.req.json();
    const owner = body.userId;
    const text = String(body.body ?? '').trim();

    if (!owner) return c.json({ success: false, error: 'userId is required' }, 400);
    if (!text) return c.json({ success: false, error: 'Write something to do' }, 400);

    // Bottom of the open list. Read rather than counted, so deleting items
    // cannot make two rows share a position.
    const { data: last } = await supabase
      .from('personal_todos')
      .select('position')
      .eq('user_id', owner)
      .order('position', { ascending: false })
      .limit(1)
      .maybeSingle();

    const { data, error } = await supabase
      .from('personal_todos')
      .insert([{
        id: `todo:${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
        user_id: owner,
        body: text,
        position: (last?.position ?? 0) + 1,
        // Both optional, and '' from an untouched input is not a date. A time
        // without a day is rejected by the CHECK constraint, so it is dropped
        // here rather than sent to fail — see add-todo-due-time.sql.
        due_on: body.dueOn || null,
        due_time: body.dueOn ? (body.dueTime || null) : null,
      }])
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error adding a to-do:', error);
    return c.json({ success: false, error: 'Failed to add it', details: String(error) }, 500);
  }
});

/**
 * Tick, untick, or reword an item.
 *
 * `userId` is required and matched in the WHERE clause, so a stray id cannot
 * reach into somebody else's list even by accident.
 */
app.put('/make-server-0abfa7cf/todos/:id', async (c) => {
  try {
    const body = await c.req.json();
    const owner = body.userId;
    if (!owner) return c.json({ success: false, error: 'userId is required' }, 400);

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

    if (body.body !== undefined) {
      const text = String(body.body).trim();
      if (!text) return c.json({ success: false, error: 'An item cannot be blank' }, 400);
      patch.body = text;
    }

    /*
     * The day and hour a line is for, both clearable.
     *
     * Clearing the day clears the hour with it: an hour with no day is not an
     * appointment, and the database says so. Leaving a stray time behind would
     * put the row in a state the CHECK constraint refuses, so the next edit of
     * anything at all would fail for no visible reason.
     */
    if (body.dueOn !== undefined) {
      patch.due_on = body.dueOn || null;
      if (!body.dueOn) patch.due_time = null;
    }
    if (body.dueTime !== undefined && body.dueOn !== '') {
      patch.due_time = body.dueTime || null;
    }

    if (body.done !== undefined) {
      patch.done = !!body.done;
      if (body.done) {
        // The owner's own date, sent from the browser. Falling back to the
        // server's would file anything ticked before 05:30 IST under yesterday.
        patch.done_on = String(body.doneOn || new Date().toISOString().slice(0, 10)).slice(0, 10);
        patch.done_at = new Date().toISOString();
      } else {
        // Unticking has to clear both, or the CHECK constraint rejects the row —
        // which is the constraint doing its job.
        patch.done_on = null;
        patch.done_at = null;
      }
    }

    const { data, error } = await supabase
      .from('personal_todos')
      .update(patch)
      .eq('id', c.req.param('id'))
      .eq('user_id', owner)
      .select()
      .maybeSingle();

    if (error) throw error;
    if (!data) return c.json({ success: false, error: 'That item is not on your list' }, 404);

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error updating a to-do:', error);
    return c.json({ success: false, error: 'Failed to update it', details: String(error) }, 500);
  }
});

/** Remove an item outright — for a line typed by mistake, not for one done. */
app.delete('/make-server-0abfa7cf/todos/:id', async (c) => {
  try {
    const userId = c.req.query('userId');
    if (!userId) return c.json({ success: false, error: 'userId is required' }, 400);

    // Selecting the deleted row back, so a request for somebody else's item is
    // reported as the miss it is rather than answered with a cheerful success
    // that deleted nothing.
    const { data, error } = await supabase
      .from('personal_todos')
      .delete()
      .eq('id', c.req.param('id'))
      .eq('user_id', userId)
      .select('id')
      .maybeSingle();

    if (error) throw error;
    if (!data) return c.json({ success: false, error: 'That item is not on your list' }, 404);

    return c.json({ success: true });
  } catch (error) {
    console.log('Error deleting a to-do:', error);
    return c.json({ success: false, error: 'Failed to remove it', details: String(error) }, 500);
  }
});

// ============================================
// CLIENT DISCUSSIONS
// ============================================
// A dated record of what was discussed with a client. Append-only by design —
// see supabase/sql/add-client-discussions.sql for why there is no update path.

const DISCUSSION_MODES = ['In person', 'Phone', 'WhatsApp', 'Email', 'Video call', 'Other'];

/** The whole thread for one client, most recent conversation first. */
app.get('/make-server-0abfa7cf/clients/:clientId/discussions', async (c) => {
  try {
    const { data, error } = await supabase
      .from('client_discussions')
      .select('*')
      .eq('client_id', c.req.param('clientId'))
      .order('discussed_on', { ascending: false })
      .order('created_at', { ascending: false });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching client discussions:', error);
    return c.json({ success: false, error: 'Failed to fetch the discussion history', details: String(error) }, 500);
  }
});

/**
 * When each client was last spoken to, across the whole book.
 *
 * One row per client rather than the full threads: the register only needs to
 * show "last discussed 12 days ago" against a name, and pulling every note for
 * 441 clients to derive one date each would be absurd.
 */
app.get('/make-server-0abfa7cf/client-discussions/latest', async (c) => {
  try {
    const { data, error } = await supabase
      .from('client_discussions')
      .select('client_id, discussed_on')
      .order('discussed_on', { ascending: false });

    if (error) throw error;

    const latest: Record<string, string> = {};
    for (const row of data || []) {
      // Ordered newest first, so the first sighting of a client is its latest.
      if (!latest[row.client_id]) latest[row.client_id] = row.discussed_on;
    }

    return c.json({ success: true, data: latest });
  } catch (error) {
    console.log('Error fetching latest discussions:', error);
    return c.json({ success: false, error: 'Failed to fetch discussion dates' }, 500);
  }
});

/**
 * Record a discussion.
 *
 * There is deliberately no PUT. The record is worth something because it cannot
 * be rewritten after the fact; a correction is a new entry saying so.
 */
app.post('/make-server-0abfa7cf/clients/:clientId/discussions', async (c) => {
  try {
    const clientId = c.req.param('clientId');
    const body = await c.req.json();

    const note = String(body.note ?? '').trim();
    if (!note) {
      return c.json({ success: false, error: 'A note of what was discussed is required' }, 400);
    }
    if (!body.recordedByName) {
      return c.json({ success: false, error: 'The record must name who is writing it' }, 400);
    }

    const today = new Date().toISOString().slice(0, 10);
    const discussedOn = String(body.discussedOn || today).slice(0, 10);
    // A conversation cannot have happened tomorrow. Guards a mistyped year as
    // much as anything deliberate.
    if (discussedOn > today) {
      return c.json({ success: false, error: 'A discussion cannot be dated in the future' }, 400);
    }

    const row = {
      id: `disc:${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
      client_id: clientId,
      discussed_on: discussedOn,
      mode: DISCUSSION_MODES.includes(body.mode) ? body.mode : 'In person',
      note,
      participants: body.participants || null,
      follow_up: body.followUp || null,
      recorded_by_id: body.recordedById || null,
      recorded_by_name: body.recordedByName,
    };

    const { data, error } = await supabase
      .from('client_discussions')
      .insert([row])
      .select()
      .single();

    if (error) throw error;

    await broadcastChange('discussions');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error recording the discussion:', error);
    return c.json({ success: false, error: 'Failed to record the discussion', details: String(error) }, 500);
  }
});

/**
 * Remove an entry. Admin only, enforced by the caller.
 *
 * The only way anything leaves this table. Kept narrow because a log that staff
 * can prune is not a log — but an entry filed against the wrong client has to be
 * removable by somebody.
 */
app.delete('/make-server-0abfa7cf/client-discussions/:id', async (c) => {
  try {
    const { error } = await supabase
      .from('client_discussions')
      .delete()
      .eq('id', c.req.param('id'));

    if (error) throw error;

    await broadcastChange('discussions');

    return c.json({ success: true });
  } catch (error) {
    console.log('Error deleting the discussion:', error);
    return c.json({ success: false, error: 'Failed to delete the entry', details: String(error) }, 500);
  }
});

// ============================================
// ITR REGISTER
// ============================================
// See docs/itr-register.md. clients (PAN) -> itr_filings (one per year).
// No separate ITR client table: 89% of the control list is already in clients.

const ITR_FILING_COLUMNS: Record<string, string> = {
  itrForm: 'itr_form',
  status: 'status',
  dataNote: 'data_note',
  dataMedium: 'data_medium',
  statusNote: 'status_note',
  partnerRemark: 'partner_remark',
  regime: 'regime',
  filedOn: 'filed_on',
  acknowledgementNo: 'acknowledgement_no',
  isAudit: 'is_audit',
  businessIncome: 'business_income',
  dueDate: 'due_date',
  cpc: 'cpc',
  itrV: 'itr_v',
  computation: 'computation',
  financialStatement: 'financial_statement',
  challan: 'challan',
  wpGroup: 'wp_group',
  responsiblePersonId: 'responsible_person_id',
  responsiblePersonName: 'responsible_person_name',
  remarks: 'remarks',
};

/**
 * The register for one financial year: every return, with its client.
 *
 * One request for the whole year. The screen is a few hundred rows and fetching
 * the client per row would be a few hundred round trips to paint it.
 */
app.get('/make-server-0abfa7cf/itr/register', async (c) => {
  try {
    const financialYear = c.req.query('fy');
    if (!financialYear) {
      return c.json({ success: false, error: 'fy query parameter is required' }, 400);
    }

    const [stored, clients] = await Promise.all([
      selectAll(() => supabase
        .from('itr_filings')
        .select('*, clients ( id, name, pan, file_number, client_type )')
        .eq('financial_year', financialYear)
        .order('id', { ascending: true })),
      selectAll(() => supabase
        .from('clients')
        .select('id, name, pan, file_number, client_type, status, selected_services, discontinued_services')
        .order('name', { ascending: true })
        .order('id', { ascending: true })),
    ]);

    const activeClients = clients.filter((client: any) =>
      client.status !== 'Inactive' &&
      (client.selected_services || []).includes('itrFees') &&
      !(client.discontinued_services || []).includes('itrFees'));
    const activeIds = new Set(activeClients.map((client: any) => client.id));
    const filingByClient = new Map(stored
      .filter((filing: any) => activeIds.has(filing.client_id))
      .map((filing: any) => [filing.client_id, filing]));

    // A service selection is enough to belong in the register. The row remains
    // virtual until someone records work, then the existing upsert persists it.
    for (const client of activeClients) {
      if (filingByClient.has(client.id)) continue;
      filingByClient.set(client.id, {
        id: `itrfil:${String(client.id).replace(/^client:pan:/, '')}:${financialYear}`,
        client_id: client.id,
        financial_year: financialYear,
        status: 'Pending',
        billing_status: 'Not Ready',
        is_audit: false,
        business_income: false,
        cpc: false,
        itr_v: false,
        computation: false,
        financial_statement: false,
        challan: false,
        return_count: 0,
        clients: client,
      });
    }

    return c.json({ success: true, data: { financialYear, filings: [...filingByClient.values()] } });
  } catch (error) {
    console.log('Error fetching ITR register:', error);
    return c.json({ success: false, error: 'Failed to fetch the ITR register', details: String(error) }, 500);
  }
});

/**
 * The returns waiting on Accounts, plus the ones Accounts has sent back.
 *
 * Both in one call: the billing screen shows them together, and a return that
 * has bounced is the first thing the person raising invoices needs to see.
 */
app.get('/make-server-0abfa7cf/itr/billing-queue', async (c) => {
  try {
    const financialYear = c.req.query('fy');
    const data = await selectAll(() => {
      let query = supabase
        .from('itr_filings')
        .select('*, clients ( id, name, pan, file_number, client_type, itr_fees )')
        .in('billing_status', ['Pending', 'Returned']);
      if (financialYear) query = query.eq('financial_year', financialYear);
      return query.order('filed_on', { ascending: true }).order('id', { ascending: true });
    });

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error fetching the ITR billing queue:', error);
    return c.json({ success: false, error: 'Failed to fetch the billing queue', details: String(error) }, 500);
  }
});

/** Accounts raises the invoice. */
app.put('/make-server-0abfa7cf/itr/filings/:id/bill', async (c) => {
  try {
    const body = await c.req.json();
    const billNumber = String(body.billNumber || '').trim();
    if (!billNumber) {
      return c.json({ success: false, error: 'A bill number is required' }, 400);
    }

    const { data, error } = await supabase
      .from('itr_filings')
      .update({
        billing_status: 'Billed',
        bill_number: billNumber,
        bill_date: body.billDate || new Date().toISOString().slice(0, 10),
        acknowledgement_no: body.acknowledgementNo || null,
        billing_remarks: body.remarks || null,
        billed_by_id: body.billedById || null,
        billed_by_name: body.billedByName || null,
        billed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', c.req.param('id'))
      .select('*, clients ( id, name, pan, file_number, client_type, itr_fees )')
      .single();

    if (error) throw error;

    await broadcastChange('itr');
    await broadcastChange('billing');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error billing the ITR return:', error);
    return c.json({ success: false, error: 'Failed to record the bill', details: String(error) }, 500);
  }
});

/**
 * Accounts sends it back for correction.
 *
 * A reason is required. "Sent back" with no explanation puts the return in a
 * queue nobody can act on, which is worse than not sending it back at all.
 */
app.put('/make-server-0abfa7cf/itr/filings/:id/return', async (c) => {
  try {
    const body = await c.req.json();
    const reason = String(body.reason || '').trim();
    if (!reason) {
      return c.json({ success: false, error: 'A reason is required to send a return back' }, 400);
    }

    const id = c.req.param('id');
    const { data: current } = await supabase
      .from('itr_filings').select('return_count').eq('id', id).maybeSingle();

    const { data, error } = await supabase
      .from('itr_filings')
      .update({
        billing_status: 'Returned',
        returned_reason: reason,
        returned_by_id: body.returnedById || null,
        returned_by_name: body.returnedByName || null,
        returned_at: new Date().toISOString(),
        return_count: (current?.return_count || 0) + 1,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select('*, clients ( id, name, pan, file_number, client_type, itr_fees )')
      .single();

    if (error) throw error;

    await broadcastChange('itr');
    await broadcastChange('billing');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error returning the ITR filing:', error);
    return c.json({ success: false, error: 'Failed to send the return back', details: String(error) }, 500);
  }
});

/** Which financial years the register holds returns for. */
app.get('/make-server-0abfa7cf/itr/financial-years', async (c) => {
  try {
    const data = await selectAll(() => supabase
      .from('itr_filings')
      .select('financial_year')
      .order('financial_year', { ascending: false })
      .order('id', { ascending: true }));

    return c.json({ success: true, data: [...new Set(data.map((r: any) => r.financial_year))] });
  } catch (error) {
    console.log('Error fetching ITR financial years:', error);
    return c.json({ success: false, error: 'Failed to fetch financial years' }, 500);
  }
});

/**
 * Create or update one return.
 *
 * Upsert on (client, year), the same key the import uses, so the two cannot
 * produce competing rows for one client's year.
 */
app.put('/make-server-0abfa7cf/itr/filings', async (c) => {
  try {
    const body = await c.req.json();
    const { clientId, financialYear } = body;

    if (!clientId || !financialYear) {
      return c.json({ success: false, error: 'clientId and financialYear are required' }, 400);
    }

    const row = pickColumns(body, ITR_FILING_COLUMNS);
    row.id = `itrfil:${clientId.replace(/^client:pan:/, '')}:${financialYear}`;
    row.client_id = clientId;
    row.financial_year = financialYear;
    row.updated_by_id = body.updatedById || null;
    row.updated_by_name = body.updatedByName || null;
    row.updated_at = new Date().toISOString();

    // Unlike GST, a filed return may legitimately have no date — two rows on the
    // control list say only "DONE". Moving OUT of Filed still clears it, so a
    // stale date cannot linger against a return that is no longer filed.
    if (row.status !== undefined && row.status !== 'Filed') row.filed_on = null;

    /*
     * Filing hands the return to Accounts. Done here rather than in the browser
     * so it holds however the status was changed, and read from the stored row
     * rather than trusted from the request: a client that has already been
     * billed must not be dragged back into the queue by someone re-saving the
     * return, and one Accounts has sent back must not silently un-return itself.
     */
    if (row.status !== undefined) {
      const { data: current } = await supabase
        .from('itr_filings')
        .select('billing_status')
        .eq('client_id', clientId)
        .eq('financial_year', financialYear)
        .maybeSingle();

      const billing = current?.billing_status || 'Not Ready';

      if (row.status === 'Filed') {
        // 'Returned' also becomes 'Pending': re-filing after a correction is
        // exactly the act of sending it back to Accounts.
        if (billing === 'Not Ready' || billing === 'Returned') row.billing_status = 'Pending';
      } else if (billing === 'Pending') {
        // Un-filed before anyone invoiced it — take it back out of the queue.
        row.billing_status = 'Not Ready';
      }
    }

    const { data, error } = await supabase
      .from('itr_filings')
      .upsert([row], { onConflict: 'client_id,financial_year' })
      .select('*, clients ( id, name, pan, file_number, client_type )')
      .single();

    if (error) throw error;

    await broadcastChange('itr');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error saving ITR filing:', error);
    return c.json({ success: false, error: 'Failed to save the return', details: String(error) }, 500);
  }
});

// ============================================
// GST COMPLIANCE REGISTER
// ============================================
// See docs/gst-compliance.md. clients (PAN) -> client_gst_registrations (GSTIN)
// -> gst_filings (one row per return per period).

/**
 * Everything about a registration except the portal login.
 *
 * Credentials are fetched separately and deliberately: the compliance grid lists
 * every registration in one call, and putting passwords in that payload would
 * put all 136 of them in the browser of anyone who opened the screen.
 */
const GST_REGISTRATION_FIELDS = `
  id, client_id, code_no, gstin, trade_name, state, filing_frequency,
  responsible_person_id, responsible_person_name, billing_frequency,
  contact_person, mobile_number, email_id,
  cash_ledger, credit_ledger, reclaimed_amount, ledger_checked_on,
  registration_date, status, cancellation_date, notes, created_at, updated_at
`;

const GST_REGISTRATION_COLUMNS: Record<string, string> = {
  clientId: 'client_id',
  codeNo: 'code_no',
  gstin: 'gstin',
  tradeName: 'trade_name',
  state: 'state',
  filingFrequency: 'filing_frequency',
  responsiblePersonId: 'responsible_person_id',
  responsiblePersonName: 'responsible_person_name',
  billingFrequency: 'billing_frequency',
  portalUserId: 'portal_user_id',
  portalPassword: 'portal_password',
  contactPerson: 'contact_person',
  mobileNumber: 'mobile_number',
  emailId: 'email_id',
  cashLedger: 'cash_ledger',
  creditLedger: 'credit_ledger',
  reclaimedAmount: 'reclaimed_amount',
  ledgerCheckedOn: 'ledger_checked_on',
  registrationDate: 'registration_date',
  status: 'status',
  cancellationDate: 'cancellation_date',
  notes: 'notes',
};

const GST_FILING_COLUMNS: Record<string, string> = {
  returnType: 'return_type',
  financialYear: 'financial_year',
  periodKey: 'period_key',
  periodLabel: 'period_label',
  periodStart: 'period_start',
  periodEnd: 'period_end',
  dueDate: 'due_date',
  status: 'status',
  dataReceivedOn: 'data_received_on',
  filedOn: 'filed_on',
  arn: 'arn',
  remarks: 'remarks',
};

function pickColumns(body: Record<string, any>, map: Record<string, string>) {
  const row: Record<string, any> = {};
  for (const [field, column] of Object.entries(map)) {
    if (body[field] !== undefined) row[column] = body[field];
  }
  return row;
}

/**
 * The register for one financial year: every registration, plus that year's
 * filings, in a single request.
 *
 * The grid is 136 rows by 24 columns. Fetching filings per registration would be
 * 136 round trips to render one screen.
 */
app.get('/make-server-0abfa7cf/gst/register', async (c) => {
  try {
    const financialYear = c.req.query('fy');
    if (!financialYear) {
      return c.json({ success: false, error: 'fy query parameter is required' }, 400);
    }
    if (!/^[0-9]{4}-[0-9]{2}$/.test(financialYear) ||
        Number(financialYear.slice(5)) !== (Number(financialYear.slice(0, 4)) + 1) % 100) {
      return c.json({ success: false, error: 'A valid financial year is required' }, 400);
    }

    // A year of filings is roughly 2 returns x 12 months x every registration —
    // several thousand rows — so both lists are paged past the 1000-row cap.
    const lastMonth = gstFinancialYearMonths(financialYear).at(-1)?.key || financialYear;
    const [registrations, filings, monthlyHistory] = await Promise.all([
      selectAll(() => supabase
        .from('client_gst_registrations')
        .select(`${GST_REGISTRATION_FIELDS}, clients ( id, name, pan, file_number, gst_discontinued_fy, selected_services, discontinued_services, service_discontinued_at )`)
        .order('code_no', { ascending: true })
        .order('id', { ascending: true })),
      selectAll(() => supabase
        .from('gst_filings')
        .select('*')
        .eq('financial_year', financialYear)
        .order('period_key', { ascending: true })
        .order('id', { ascending: true })),
      // A Discontinued status can begin in an earlier year. Read only the two
      // monthly return streams up to this register's last month so the latest
      // explicit status can be carried forward (or stopped) correctly.
      selectAll(() => supabase
        .from('gst_filings')
        .select('*')
        .in('return_type', ['GSTR-1', 'GSTR-3B'])
        .lte('period_key', lastMonth)
        .order('period_key', { ascending: true })
        .order('id', { ascending: true })),
    ]);

    const visibleRegistrations = registrations.filter(r =>
      gstClientVisibleInYear(r.clients?.gst_discontinued_fy, financialYear));
    const visibleIds = new Set(visibleRegistrations.map(r => r.id));
    const visibleFilings = filings.filter(f => visibleIds.has(f.registration_id));
    const history = monthlyHistory.filter(f => visibleIds.has(f.registration_id));
    return c.json({
      success: true,
      data: { financialYear, registrations: visibleRegistrations,
        filings: carryForwardDiscontinuedFilings(
          financialYear,
          visibleRegistrations.map(r => r.id),
          [...visibleFilings.filter(f => f.return_type !== 'GSTR-1' && f.return_type !== 'GSTR-3B'), ...history],
        ) },
    });
  } catch (error) {
    console.log('Error fetching GST register:', error);
    return c.json({ success: false, error: 'Failed to fetch GST register', details: String(error) }, 500);
  }
});

/** Which financial years the register holds anything for. */
app.get('/make-server-0abfa7cf/gst/financial-years', async (c) => {
  try {
    const data = await selectAll(() => supabase
      .from('gst_filings')
      .select('financial_year')
      .order('financial_year', { ascending: false })
      .order('id', { ascending: true }));

    const years = [...new Set(data.map((r: any) => r.financial_year))];
    return c.json({ success: true, data: years });
  } catch (error) {
    console.log('Error fetching GST financial years:', error);
    return c.json({ success: false, error: 'Failed to fetch financial years' }, 500);
  }
});

app.get('/make-server-0abfa7cf/gst/registrations/:id', async (c) => {
  try {
    const { data, error } = await supabase
      .from('client_gst_registrations')
      .select(`${GST_REGISTRATION_FIELDS}, clients ( id, name, pan, file_number )`)
      .eq('id', c.req.param('id'))
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error fetching GST registration:', error);
    return c.json({ success: false, error: 'Failed to fetch registration' }, 500);
  }
});

/**
 * The portal login for one registration.
 *
 * Separate from every other read so that fetching a password is always a
 * deliberate act against a named registration, never a side effect of opening a
 * list. There is no per-role restriction on it yet — see the credentials section
 * of docs/gst-compliance.md.
 */
app.get('/make-server-0abfa7cf/gst/registrations/:id/credentials', async (c) => {
  try {
    const { data, error } = await supabase
      .from('client_gst_registrations')
      .select('id, gstin, portal_user_id, portal_password')
      .eq('id', c.req.param('id'))
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error fetching GST credentials:', error);
    return c.json({ success: false, error: 'Failed to fetch credentials' }, 500);
  }
});

app.post('/make-server-0abfa7cf/gst/registrations', async (c) => {
  try {
    const body = await c.req.json();
    const gstin = typeof body.gstin === 'string' ? body.gstin.trim().toUpperCase() : '';

    if (!gstin) return c.json({ success: false, error: 'GSTIN is required' }, 400);
    if (!body.clientId) return c.json({ success: false, error: 'clientId is required' }, 400);

    // A GSTIN is unique nationally, so the same registration appearing under a
    // second client is always a mistake — and one worth naming, because the
    // likely cause is the client having been entered twice.
    const { data: clash } = await supabase
      .from('client_gst_registrations')
      .select('id, client_id, clients ( name )')
      .eq('gstin', gstin)
      .maybeSingle();

    if (clash) {
      const owner = (clash as any).clients?.name || clash.client_id;
      return c.json({
        success: false,
        error: `GSTIN ${gstin} is already registered under ${owner}`,
        existingRegistrationId: clash.id,
      }, 409);
    }

    const row = pickColumns(body, GST_REGISTRATION_COLUMNS);
    row.gstin = gstin;
    row.id = `gstreg:${gstin}`;
    row.status = row.status || 'Active';
    row.filing_frequency = row.filing_frequency || 'Monthly';

    const { data, error } = await supabase
      .from('client_gst_registrations')
      .insert([row])
      .select(GST_REGISTRATION_FIELDS)
      .single();

    if (error) throw error;

    await broadcastChange('gst');
    await broadcastChange('clients');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error creating GST registration:', error);
    return c.json({ success: false, error: 'Failed to create registration', details: String(error) }, 500);
  }
});

app.put('/make-server-0abfa7cf/gst/registrations/:id', async (c) => {
  try {
    const body = await c.req.json();
    const row = pickColumns(body, GST_REGISTRATION_COLUMNS);

    // The GSTIN is the row's identity and the id is derived from it. Changing it
    // would silently orphan every filing already recorded against it, so a
    // correction means deleting the registration and adding it again.
    delete row.gstin;

    // Changing the staff name from the register sends the name alone. Link it
    // to a user when exactly one matches by full or first name, as the Excel
    // import does; otherwise drop the old link so it cannot point at whoever
    // held the row before.
    if (row.responsible_person_name !== undefined && body.responsiblePersonId === undefined) {
      row.responsible_person_name = String(row.responsible_person_name || '').trim() || null;
      const needle = String(row.responsible_person_name || '').toLowerCase();
      const { data: users, error: usersError } = await supabase.from('users').select('id, name');
      if (usersError) throw usersError;
      const names = (users || []).map((u: any) => ({ id: u.id, lower: String(u.name || '').trim().toLowerCase() }));
      const exact = names.filter(u => u.lower === needle);
      const first = names.filter(u => u.lower.split(/\s+/)[0] === needle);
      row.responsible_person_id = !needle ? null
        : exact.length === 1 ? exact[0].id
        : first.length === 1 ? first[0].id : null;
    }

    const { data, error } = await supabase
      .from('client_gst_registrations')
      .update(row)
      .eq('id', c.req.param('id'))
      .select(GST_REGISTRATION_FIELDS)
      .single();

    if (error) throw error;

    await broadcastChange('gst');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error updating GST registration:', error);
    return c.json({ success: false, error: 'Failed to update registration', details: String(error) }, 500);
  }
});

/**
 * Refresh the GST register from the office workbook in one request.
 *
 * The browser parses the XLSX and sends only the recognised registration fields
 * and non-blank filing cells. GSTIN is the sole match key: similar party names
 * are never enough evidence to attach statutory records to a client. Existing
 * rows are updated in place and blank sheet cells do not delete app data.
 */
const GST_IMPORT_SETTINGS_KEY = 'settings:gst-excel-import';

app.get('/make-server-0abfa7cf/gst/import-workbook/settings', async (c) => {
  try {
    const settings = await kvStore.get(GST_IMPORT_SETTINGS_KEY);
    return c.json({ success: true, data: settings || null });
  } catch (error) {
    console.log('Error fetching GST import settings:', error);
    return c.json({ success: false, error: 'Failed to load GST import settings' }, 500);
  }
});

/** Recent import references only; the row snapshots themselves never leave the server. */
app.get('/make-server-0abfa7cf/gst/import-workbook/history', async (c) => {
  try {
    const backups = await kvStore.getByPrefix('gst-import-backup:');
    const history = backups
      .map((backup: any) => ({
        importId: backup.importId,
        createdAt: backup.createdAt,
        createdByName: backup.createdByName || null,
        financialYear: backup.financialYear,
        rolledBackAt: backup.rolledBackAt || null,
        summary: backup.summary || null,
      }))
      .sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 10);
    return c.json({ success: true, data: history });
  } catch (error) {
    console.log('Error fetching GST import history:', error);
    return c.json({ success: false, error: 'Failed to load GST import history' }, 500);
  }
});

app.put('/make-server-0abfa7cf/gst/import-workbook', async (c) => {
  try {
    const body = await c.req.json();
    const financialYear = String(body.financialYear || '');
    const registrationInputs = Array.isArray(body.registrations) ? body.registrations : [];
    const filingInputs = Array.isArray(body.filings) ? body.filings : [];

    if (!/^[0-9]{4}-[0-9]{2}$/.test(financialYear) ||
        Number(financialYear.slice(5)) !== (Number(financialYear.slice(0, 4)) + 1) % 100) {
      return c.json({ success: false, error: 'A valid financial year is required' }, 400);
    }
    if (registrationInputs.length > 2000 || filingInputs.length > 10000) {
      return c.json({ success: false, error: 'The workbook is larger than the GST import limit' }, 400);
    }

    // The first upload establishes the boundary between records already
    // maintained in the app and records Excel is allowed to own. The timestamp
    // is persisted and reused forever: choosing a later date on a later upload
    // must never widen the overwrite window over historical work.
    const previousImportSettings = await kvStore.get(GST_IMPORT_SETTINGS_KEY);
    let importSettings = previousImportSettings;
    if (!importSettings) {
      const preserveThrough = String(body.preserveThrough || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(preserveThrough)) {
        return c.json({ success: false, error: 'Choose the date through which system records must be preserved' }, 400);
      }
      const indiaDate = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date());
      if (preserveThrough > indiaDate) {
        return c.json({ success: false, error: 'The preservation date cannot be in the future' }, 400);
      }
      const cutoffAt = preserveThrough === indiaDate
        ? new Date().toISOString()
        : new Date(`${preserveThrough}T23:59:59.999+05:30`).toISOString();
      importSettings = {
        cutoffDate: preserveThrough,
        cutoffAt,
        createdAt: new Date().toISOString(),
        createdById: body.updatedById || null,
        createdByName: body.updatedByName || null,
      };
    }
    const cutoffAt = String(importSettings.cutoffAt || '');
    const cutoffMs = Date.parse(cutoffAt);
    if (!Number.isFinite(cutoffMs)) throw new Error('GST Excel import cutoff is invalid');

    const gstins = [...new Set([...registrationInputs, ...filingInputs]
      .map((r: any) => String(r.gstin || '').trim().toUpperCase())
      .filter(Boolean))];
    if (!gstins.length) return c.json({ success: false, error: 'No GSTIN rows were supplied' }, 400);

    const existing = await selectAll(() => supabase
      .from('client_gst_registrations')
      .select('*')
      .in('gstin', gstins)
      .order('id', { ascending: true }));
    const registrationByGstin = new Map(existing.map((r: any) => [String(r.gstin).toUpperCase(), r]));

    // Responsible staff in the workbook are often recorded by first name. A
    // unique full-name or first-name match is used; ambiguous names stay text
    // only instead of being silently assigned to the wrong person.
    const { data: users, error: usersError } = await supabase.from('users').select('id, name');
    if (usersError) throw usersError;
    const people = (users || []).map((u: any) => ({
      id: u.id,
      name: String(u.name || '').trim(),
      lower: String(u.name || '').trim().toLowerCase(),
      first: String(u.name || '').trim().split(/\s+/)[0].toLowerCase(),
    }));
    const staffId = (name: string) => {
      const needle = String(name || '').trim().toLowerCase();
      if (!needle) return null;
      const exact = people.filter((u: any) => u.lower === needle);
      if (exact.length === 1) return exact[0].id;
      const first = people.filter((u: any) => u.first === needle);
      return first.length === 1 ? first[0].id : null;
    };

    const unmatched: Array<{ gstin: string; rowNumber: number | null }> = gstins
      .filter(gstin => !registrationByGstin.has(gstin))
      .map(gstin => {
        const source = [...registrationInputs, ...filingInputs]
          .find((r: any) => String(r.gstin || '').trim().toUpperCase() === gstin);
        return { gstin, rowNumber: Number(source?.rowNumber) || null };
      });
    const registrationUpdates: Array<{ id: string; row: Record<string, any>; before: any }> = [];
    let registrationsProtected = 0;
    for (const input of registrationInputs) {
      const gstin = String(input.gstin || '').trim().toUpperCase();
      const match: any = registrationByGstin.get(gstin);
      if (!match) {
        continue;
      }
      const lastChanged = Date.parse(String(match.updated_at || ''));
      if (!Number.isFinite(lastChanged) || lastChanged <= cutoffMs) {
        registrationsProtected++;
        continue;
      }
      const row = pickColumns(input, GST_REGISTRATION_COLUMNS);
      delete row.gstin;
      delete row.client_id;
      if (input.responsiblePersonName !== undefined) {
        row.responsible_person_id = staffId(input.responsiblePersonName);
      }
      row.updated_at = new Date().toISOString();
      registrationUpdates.push({ id: match.id, row, before: match });
    }

    const validStatuses = new Set([
      'Pending', 'Message Sent', 'Data Not Provided', 'Data Received', 'OTP Awaited',
      'Challan Sent', 'Nil', 'Filed', 'Not Applicable', 'Discontinued',
    ]);
    const fyStart = Number(financialYear.slice(0, 4));
    const annualFinancialYear = `${fyStart - 1}-${String(fyStart % 100).padStart(2, '0')}`;
    const acceptedFinancialYears = new Set([financialYear, annualFinancialYear]);
    const matchedRegistrationIds = [...registrationByGstin.values()].map((r: any) => r.id);
    const existingFilings = matchedRegistrationIds.length
      ? await selectAll(() => supabase
        .from('gst_filings')
        .select('*')
        .in('registration_id', matchedRegistrationIds)
        .in('financial_year', [...acceptedFinancialYears])
        .order('id', { ascending: true }))
      : [];
    const existingFilingByKey = new Map(existingFilings.map((row: any) => [
      `${row.registration_id}|${row.return_type}|${row.period_key}`,
      row,
    ]));
    const filingRows: any[] = [];
    let skippedFilings = 0;
    let filingsProtected = 0;
    for (const input of filingInputs) {
      const gstin = String(input.gstin || '').trim().toUpperCase();
      const match: any = registrationByGstin.get(gstin);
      if (!match) { skippedFilings++; continue; }
      if (!['GSTR-1', 'GSTR-3B', 'GSTR-4', 'GSTR-9', 'GSTR-9C'].includes(input.returnType) || !validStatuses.has(input.status)) {
        return c.json({ success: false, error: `Invalid filing value on workbook row ${input.rowNumber || '?'}` }, 400);
      }
      const filingYear = String(input.financialYear || '');
      if (!acceptedFinancialYears.has(filingYear) ||
          !/^[0-9]{4}-[0-9]{2}$/.test(filingYear) ||
          Number(filingYear.slice(5)) !== (Number(filingYear.slice(0, 4)) + 1) % 100 ||
          !/^\d{4}-\d{2}$/.test(String(input.periodKey || ''))) {
        return c.json({ success: false, error: `Invalid filing period on workbook row ${input.rowNumber || '?'}` }, 400);
      }
      if (input.status === 'Filed' && !/^\d{4}-\d{2}-\d{2}$/.test(String(input.filedOn || ''))) {
        return c.json({ success: false, error: `A filed date is missing on workbook row ${input.rowNumber || '?'}` }, 400);
      }

      const existingFiling: any = existingFilingByKey.get(`${match.id}|${input.returnType}|${input.periodKey}`);
      if (existingFiling) {
        const lastChanged = Date.parse(String(existingFiling.updated_at || ''));
        if (!Number.isFinite(lastChanged) || lastChanged <= cutoffMs) {
          filingsProtected++;
          continue;
        }
      }

      const row = pickColumns(input, GST_FILING_COLUMNS);
      row.id = `gstfil:${gstin}:${input.returnType}:${input.periodKey}`;
      row.registration_id = match.id;
      row.return_type = input.returnType;
      row.financial_year = filingYear;
      row.period_key = input.periodKey;
      row.filed_on = input.status === 'Filed' ? input.filedOn : null;
      row.updated_by_id = body.updatedById || null;
      row.updated_by_name = body.updatedByName || null;
      row.updated_at = new Date().toISOString();
      filingRows.push(row);
    }

    // Snapshot the exact rows this import can touch before changing any of
    // them. A null `before` means the import created that filing, so rollback
    // deletes it; otherwise rollback upserts the complete previous row.
    const importId = `gst-import-${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const filingChanges = filingRows.map(row => ({
      id: row.id,
      before: existingFilingByKey.get(`${row.registration_id}|${row.return_type}|${row.period_key}`) || null,
    }));
    const discontinuedRegistrationIds = new Set(filingRows
      .filter(row => row.status === 'Discontinued')
      .map(row => row.registration_id));
    const affectedClientIds = [...new Set([...registrationByGstin.values()]
      .filter((registration: any) => discontinuedRegistrationIds.has(registration.id))
      .map((registration: any) => registration.client_id)
      .filter(Boolean))];
    const clientChanges = affectedClientIds.length
      ? await selectAll(() => supabase
        .from('clients')
        .select('*')
        .in('id', affectedClientIds)
        .order('id', { ascending: true }))
      : [];
    const backup = {
      importId,
      createdAt: new Date().toISOString(),
      createdById: body.updatedById || null,
      createdByName: body.updatedByName || null,
      financialYear,
      settingsBefore: previousImportSettings || null,
      summary: {
        registrationsUpdated: registrationUpdates.length,
        registrationsProtected,
        filingsUpdated: filingRows.length,
        filingsProtected,
        unmatched,
        skippedFilings,
      },
      clientChanges: clientChanges.map((before: any) => ({ id: before.id, before })),
      registrationChanges: registrationUpdates.map(change => ({ id: change.id, before: change.before })),
      filingChanges,
      rolledBackAt: null,
      rolledBackById: null,
      rolledBackByName: null,
    };
    await kvStore.set(`gst-import-backup:${importId}`, backup);
    if (!previousImportSettings) await kvStore.set(GST_IMPORT_SETTINGS_KEY, importSettings);

    for (const change of registrationUpdates) {
      const { error } = await supabase
        .from('client_gst_registrations')
        .update(change.row)
        .eq('id', change.id);
      if (error) throw error;
    }

    for (let start = 0; start < filingRows.length; start += 500) {
      const { error } = await supabase
        .from('gst_filings')
        .upsert(filingRows.slice(start, start + 500), { onConflict: 'registration_id,return_type,period_key' });
      if (error) throw error;
    }

    await broadcastChange('gst');
    if (filingRows.some(r => r.status === 'Discontinued')) await broadcastChange('clients');
    return c.json({
      success: true,
      data: {
        importId,
        registrationsUpdated: registrationUpdates.length,
        registrationsProtected,
        filingsUpdated: filingRows.length,
        filingsProtected,
        unmatched,
        skippedFilings,
        cutoffDate: importSettings.cutoffDate,
        cutoffAt: importSettings.cutoffAt,
      },
    });
  } catch (error) {
    console.log('Error importing GST workbook:', error);
    return c.json({ success: false, error: 'Failed to import the GST workbook', details: String(error) }, 500);
  }
});

/** Restore the exact database state captured immediately before one import. */
app.post('/make-server-0abfa7cf/gst/import-workbook/:importId/rollback', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const importId = c.req.param('importId');
    if (!/^gst-import-[0-9]+_[a-z0-9]+$/.test(importId)) {
      return c.json({ success: false, error: 'Invalid GST import reference' }, 400);
    }
    const key = `gst-import-backup:${importId}`;
    const backup = await kvStore.get(key);
    if (!backup) return c.json({ success: false, error: 'GST import backup was not found' }, 404);
    if (backup.rolledBackAt) {
      return c.json({ success: false, error: `This import was already rolled back on ${backup.rolledBackAt}` }, 409);
    }
    const activeBackups = await kvStore.getByPrefix('gst-import-backup:');
    const laterImport = activeBackups.find((item: any) =>
      !item.rolledBackAt && item.importId !== importId && item.createdAt > backup.createdAt);
    if (laterImport) {
      return c.json({
        success: false,
        error: `Roll back the later GST import ${laterImport.importId} first`,
      }, 409);
    }

    const registrationRows = (backup.registrationChanges || [])
      .map((change: any) => change.before)
      .filter(Boolean);
    const clientRows = (backup.clientChanges || [])
      .map((change: any) => change.before)
      .filter(Boolean);
    const filingRows = (backup.filingChanges || [])
      .map((change: any) => change.before)
      .filter(Boolean);
    const insertedFilingIds = (backup.filingChanges || [])
      .filter((change: any) => !change.before)
      .map((change: any) => change.id);

    for (let start = 0; start < registrationRows.length; start += 250) {
      const { error } = await supabase
        .from('client_gst_registrations')
        .upsert(registrationRows.slice(start, start + 250), { onConflict: 'id' });
      if (error) throw error;
    }
    for (let start = 0; start < filingRows.length; start += 500) {
      const { error } = await supabase
        .from('gst_filings')
        .upsert(filingRows.slice(start, start + 500), { onConflict: 'id' });
      if (error) throw error;
    }
    for (let start = 0; start < insertedFilingIds.length; start += 500) {
      const { error } = await supabase
        .from('gst_filings')
        .delete()
        .in('id', insertedFilingIds.slice(start, start + 500));
      if (error) throw error;
    }
    // Filing upserts can fire the Discontinued lifecycle trigger. Restore the
    // owning client afterwards so rollback wins over that side effect too.
    for (let start = 0; start < clientRows.length; start += 250) {
      const { error } = await supabase
        .from('clients')
        .upsert(clientRows.slice(start, start + 250), { onConflict: 'id' });
      if (error) throw error;
    }

    if (backup.settingsBefore) await kvStore.set(GST_IMPORT_SETTINGS_KEY, backup.settingsBefore);
    else await kvStore.del(GST_IMPORT_SETTINGS_KEY);

    backup.rolledBackAt = new Date().toISOString();
    backup.rolledBackById = body.updatedById || null;
    backup.rolledBackByName = body.updatedByName || null;
    await kvStore.set(key, backup);
    await broadcastChange('gst');
    await broadcastChange('clients');

    return c.json({
      success: true,
      data: {
        importId,
        clientsRestored: clientRows.length,
        registrationsRestored: registrationRows.length,
        filingsRestored: filingRows.length,
        filingsRemoved: insertedFilingIds.length,
      },
    });
  } catch (error) {
    console.log('Error rolling back GST workbook import:', error);
    return c.json({ success: false, error: 'Failed to roll back the GST workbook import', details: String(error) }, 500);
  }
});

/**
 * Set the state of one cell of the register.
 *
 * Upsert rather than update, because most cells have no row yet: the import only
 * writes periods that were worked on, so the first time anyone touches a month
 * it is being created, not edited. Keyed on
 * (registration, return type, period) — the same key the import uses, so the two
 * cannot produce competing rows for one cell.
 */
app.put('/make-server-0abfa7cf/gst/filings', async (c) => {
  try {
    const body = await c.req.json();
    const { registrationId, returnType, periodKey } = body;

    if (!registrationId || !returnType || !periodKey) {
      return c.json({
        success: false,
        error: 'registrationId, returnType and periodKey are required',
      }, 400);
    }

    const row = pickColumns(body, GST_FILING_COLUMNS);
    row.id = `gstfil:${registrationId.replace(/^gstreg:/, '')}:${returnType}:${periodKey}`;
    row.registration_id = registrationId;
    row.return_type = returnType;
    row.period_key = periodKey;
    row.updated_by_id = body.updatedById || null;
    row.updated_by_name = body.updatedByName || null;
    row.updated_at = new Date().toISOString();

    // The database rejects 'Filed' without a date and any other status with one.
    // Clearing the counterpart here means moving a cell back out of Filed just
    // works, instead of failing on a constraint the user never sees.
    if (row.status === 'Filed') {
      if (!row.filed_on) row.filed_on = new Date().toISOString().slice(0, 10);
    } else if (row.status !== undefined) {
      row.filed_on = null;
    }

    const { data, error } = await supabase
      .from('gst_filings')
      .upsert([row], { onConflict: 'registration_id,return_type,period_key' })
      .select()
      .single();

    if (error) throw error;

    await broadcastChange('gst');
    if (row.status === 'Discontinued') await broadcastChange('clients');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error saving GST filing:', error);
    const databaseError = error as { code?: string; message?: string };
    if (databaseError.code === '23514' && databaseError.message?.includes('gst_filings_status_check')) {
      return c.json({
        success: false,
        error: 'GST Discontinued status is not configured. Run add-gst-discontinued-client-lifecycle.sql.',
      }, 500);
    }
    return c.json({ success: false, error: 'Failed to save filing', details: String(error) }, 500);
  }
});

// ============================================
// PASSWORD MANAGEMENT ENDPOINTS
// ============================================

// Change Password
app.post('/make-server-0abfa7cf/change-password', async (c) => {
  try {
    const body = await c.req.json();
    const { email, currentPassword, newPassword } = body;

    console.log('Change password request for:', email);

    // Find user
    const { data: users, error: userError } = await supabase
      .from('users')
      .select('*')
      .eq('email', email)
      .limit(1);

    if (userError) {
      console.log('Error fetching user:', userError);
      return c.json({ success: false, error: 'Database error: ' + userError.message }, 500);
    }

    if (!users || users.length === 0) {
      console.log('User not found:', email);
      return c.json({ success: false, error: 'User not found' }, 404);
    }

    const user = users[0];

    // Check if password column exists
    if (!user.hasOwnProperty('password') || user.password === null || user.password === undefined) {
      console.log('Password column missing. Run database-password-features.sql migration.');
      return c.json({
        success: false,
        error: 'Password feature not configured. Please run database-password-features.sql migration in Supabase.'
      }, 500);
    }

    // Verify current password
    if (!(await verifyPassword(currentPassword, user.password))) {
      console.log('Current password incorrect');
      return c.json({ success: false, error: 'Current password is incorrect' }, 401);
    }

    // Update password
    const { error: updateError } = await supabase
      .from('users')
      .update({ password: await hashPassword(newPassword) })
      .eq('id', user.id);

    if (updateError) {
      console.log('Error updating password:', updateError);
      return c.json({ success: false, error: 'Failed to update password: ' + updateError.message }, 500);
    }

    console.log('Password changed successfully for:', email);
    return c.json({ success: true, message: 'Password changed successfully' });
  } catch (error) {
    console.log('Error changing password:', error);
    return c.json({ success: false, error: 'Failed to change password: ' + String(error) }, 500);
  }
});

// Send OTP for password reset
app.post('/make-server-0abfa7cf/send-otp', async (c) => {
  try {
    const body = await c.req.json();
    const { method, contact } = body;

    // Find user by email or mobile
    let user;
    if (method === 'email') {
      const { data: users } = await supabase
        .from('users')
        .select('*')
        .eq('email', contact)
        .limit(1);
      user = users && users.length > 0 ? users[0] : null;
    } else {
      // For mobile, you would need to add a mobile column to users table
      return c.json({ success: false, error: 'Mobile OTP not configured. Please use email OTP.' }, 400);
    }

    if (!user) {
      return c.json({ success: false, error: 'User not found with this contact information' }, 404);
    }

    // Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpId = `otp:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Store OTP in database
    await supabase.from('password_reset_otps').insert([{
      id: otpId,
      user_id: user.id,
      user_email: method === 'email' ? contact : user.email,
      user_mobile: method === 'mobile' ? contact : null,
      otp,
      method,
      expires_at: expiresAt.toISOString(),
    }]);

    // TODO: Send OTP via email/SMS service
    // For now, OTP is stored in database - in production, integrate with SendGrid/Twilio
    console.log(`OTP for ${contact}: ${otp} (expires at ${expiresAt.toISOString()})`);

    return c.json({
      success: true,
      message: `OTP sent to your ${method}`,
      // In development, return OTP for testing (REMOVE IN PRODUCTION!)
      devOtp: otp,
    });
  } catch (error) {
    console.log('Error sending OTP:', error);
    return c.json({ success: false, error: 'Failed to send OTP' }, 500);
  }
});

// Verify OTP
app.post('/make-server-0abfa7cf/verify-otp', async (c) => {
  try {
    const body = await c.req.json();
    const { method, contact, otp } = body;

    // Find matching OTP
    const { data: otps, error: otpError } = await supabase
      .from('password_reset_otps')
      .select('*')
      .eq(method === 'email' ? 'user_email' : 'user_mobile', contact)
      .eq('otp', otp)
      .eq('method', method)
      .eq('verified', false)
      .eq('used', false)
      .order('created_at', { ascending: false })
      .limit(1);

    if (otpError) throw otpError;

    if (!otps || otps.length === 0) {
      return c.json({ success: false, error: 'Invalid or expired OTP' }, 400);
    }

    const otpRecord = otps[0];

    // Check if expired
    if (new Date(otpRecord.expires_at) < new Date()) {
      return c.json({ success: false, error: 'OTP has expired' }, 400);
    }

    // Mark as verified
    await supabase
      .from('password_reset_otps')
      .update({ verified: true })
      .eq('id', otpRecord.id);

    return c.json({ success: true, message: 'OTP verified successfully' });
  } catch (error) {
    console.log('Error verifying OTP:', error);
    return c.json({ success: false, error: 'Failed to verify OTP' }, 500);
  }
});

// Reset Password
app.post('/make-server-0abfa7cf/reset-password', async (c) => {
  try {
    const body = await c.req.json();
    const { method, contact, otp, newPassword } = body;

    // Find and verify OTP
    const { data: otps, error: otpError } = await supabase
      .from('password_reset_otps')
      .select('*')
      .eq(method === 'email' ? 'user_email' : 'user_mobile', contact)
      .eq('otp', otp)
      .eq('method', method)
      .eq('verified', true)
      .eq('used', false)
      .order('created_at', { ascending: false })
      .limit(1);

    if (otpError) throw otpError;

    if (!otps || otps.length === 0) {
      return c.json({ success: false, error: 'Invalid or already used OTP' }, 400);
    }

    const otpRecord = otps[0];

    // Check if expired
    if (new Date(otpRecord.expires_at) < new Date()) {
      return c.json({ success: false, error: 'OTP has expired' }, 400);
    }

    // Update user password
    const { error: updateError } = await supabase
      .from('users')
      .update({ password: await hashPassword(newPassword) })
      .eq('id', otpRecord.user_id);

    if (updateError) throw updateError;

    // Mark OTP as used
    await supabase
      .from('password_reset_otps')
      .update({ used: true })
      .eq('id', otpRecord.id);

    return c.json({ success: true, message: 'Password reset successfully' });
  } catch (error) {
    console.log('Error resetting password:', error);
    return c.json({ success: false, error: 'Failed to reset password' }, 500);
  }
});

// ============================================
// TASK ASSIGNMENTS
// ============================================

// Create assignment
app.post('/make-server-0abfa7cf/assignments', async (c) => {
  try {
    const body = await c.req.json();

    const assignmentId = 'assign:' + crypto.randomUUID();

    const assignment = {
      id: assignmentId,
      task_name: body.taskName,
      client_name: body.clientName,
      category: body.category,
      priority: body.priority,
      assigned_from_id: body.assignedFromId,
      assigned_from_name: body.assignedFromName,
      assigned_to_id: body.assignedToId,
      assigned_to_name: body.assignedToName,
      status: 'Pending',
      notes: body.notes,
      assigned_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const { data, error } = await supabase
      .from('task_assignments')
      .insert(assignment)
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error creating assignment:', error);
    return c.json({ success: false, error: 'Failed to create assignment' }, 500);
  }
});

// Get assignments for a user
app.get('/make-server-0abfa7cf/assignments/user/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');

    const { data, error } = await supabase
      .from('task_assignments')
      .select('*')
      .eq('assigned_to_id', userId)
      .order('assigned_at', { ascending: false });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching assignments:', error);
    return c.json({ success: false, error: 'Failed to fetch assignments' }, 500);
  }
});

// Get all assignments (for partners)
app.get('/make-server-0abfa7cf/assignments', async (c) => {
  try {
    const { data, error } = await supabase
      .from('task_assignments')
      .select('*')
      .order('assigned_at', { ascending: false });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching all assignments:', error);
    return c.json({ success: false, error: 'Failed to fetch assignments' }, 500);
  }
});

// Update assignment status
app.put('/make-server-0abfa7cf/assignments/:assignmentId/status', async (c) => {
  try {
    const assignmentId = c.req.param('assignmentId');
    const body = await c.req.json();
    const { status, notes } = body;

    const updateData: any = {
      status: status,
      responded_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    if (notes) {
      updateData.notes = notes;
    }

    const { data, error } = await supabase
      .from('task_assignments')
      .update(updateData)
      .eq('id', assignmentId)
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error updating assignment status:', error);
    return c.json({ success: false, error: 'Failed to update assignment status' }, 500);
  }
});

// ============================================
// NOTIFICATIONS
// ============================================

// Get notifications for a user
// Web Push: expose the public VAPID key so the browser can subscribe
app.get('/make-server-0abfa7cf/push/vapid-public-key', (c) => {
  return c.json({ success: true, key: VAPID_PUBLIC });
});

// Web Push: save a browser push subscription for a user (upsert by endpoint)
app.post('/make-server-0abfa7cf/push/subscribe', async (c) => {
  try {
    const { userId, subscription } = await c.req.json();
    const endpoint = subscription?.endpoint;
    if (!userId || !endpoint) {
      return c.json({ success: false, error: 'userId and subscription are required' }, 400);
    }
    const { error } = await supabase.from('push_subscriptions').upsert({
      id: `push:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      user_id: userId,
      endpoint,
      subscription: JSON.stringify(subscription),
    }, { onConflict: 'endpoint' });
    if (error) throw error;
    return c.json({ success: true });
  } catch (error) {
    console.log('Error saving push subscription:', error);
    return c.json({ success: false, error: 'Failed to save subscription' }, 500);
  }
});

// Mobile app: save a phone's push token for a user. One row per device token,
// so a phone that changes hands follows its new user rather than notifying both.
app.post('/make-server-0abfa7cf/push/register-native', async (c) => {
  try {
    const { userId, token, platform } = await c.req.json();
    if (!token || typeof token !== 'string' || !['android', 'ios'].includes(platform)) {
      return c.json({ success: false, error: 'token and platform (android or ios) are required' }, 400);
    }
    const actor = await activeActor(userId);
    if (!actor) return c.json({ success: false, error: 'Unknown or inactive user' }, 403);

    const { error } = await supabase.from('push_subscriptions').upsert({
      id: `push:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      user_id: actor.id,
      endpoint: `${platform}:${token}`,
      subscription: JSON.stringify({ native: platform, token }),
    }, { onConflict: 'endpoint' });
    if (error) throw error;
    return c.json({ success: true });
  } catch (error) {
    console.log('Error saving native push token:', error);
    return c.json({ success: false, error: 'Failed to save push token' }, 500);
  }
});

app.get('/make-server-0abfa7cf/notifications/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');

    const { data, error} = await supabase
      .from('notifications')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching notifications:', error);
    return c.json({ success: false, error: 'Failed to fetch notifications' }, 500);
  }
});

// Mark notification as read
app.put('/make-server-0abfa7cf/notifications/:notificationId/read', async (c) => {
  try {
    const notificationId = c.req.param('notificationId');

    const { data, error } = await supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('id', notificationId)
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error marking notification as read:', error);
    return c.json({ success: false, error: 'Failed to mark notification as read' }, 500);
  }
});

// Mark all notifications as read
app.put('/make-server-0abfa7cf/notifications/:userId/read-all', async (c) => {
  try {
    const userId = c.req.param('userId');

    const { data, error } = await supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('user_id', userId)
      .eq('is_read', false);

    if (error) throw error;

    return c.json({ success: true, message: 'All notifications marked as read' });
  } catch (error) {
    console.log('Error marking all notifications as read:', error);
    return c.json({ success: false, error: 'Failed to mark all notifications as read' }, 500);
  }
});

// Dismiss a notification outright. Marking read only dims it; a user who has
// dealt with something wants it gone, and without this the list only ever grows.
app.delete('/make-server-0abfa7cf/notifications/:notificationId', async (c) => {
  try {
    const notificationId = c.req.param('notificationId');

    const { error } = await supabase
      .from('notifications')
      .delete()
      .eq('id', notificationId);

    if (error) throw error;

    return c.json({ success: true, message: 'Notification deleted' });
  } catch (error) {
    console.log('Error deleting notification:', error);
    return c.json({ success: false, error: 'Failed to delete notification' }, 500);
  }
});

// ============================================
// LEAVE MANAGEMENT
// ============================================

// Apply for leave
app.post('/make-server-0abfa7cf/leave/apply', async (c) => {
  try {
    const body = await c.req.json();
    const { userId, userName, leaveType, fromDate, toDate, isHalfDay, totalDays, reason } = body;

    /**
     * id and user_name were both omitted. leave_applications.id is a TEXT
     * primary key with no default and user_name is NOT NULL, so every insert
     * failed on a null violation — applying for leave has never worked.
     *
     * The name is looked up rather than trusted from the client: it is stored
     * denormalised on the row, and a caller could otherwise file leave under
     * somebody else's name.
     */
    let resolvedName = userName;
    if (!resolvedName) {
      const { data: u } = await supabase
        .from('users').select('name').eq('id', userId).maybeSingle();
      resolvedName = u?.name || 'Unknown';
    }

    const { data, error } = await supabase
      .from('leave_applications')
      .insert([{
        id: `leave:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        user_id: userId,
        user_name: resolvedName,
        leave_type: leaveType,
        from_date: fromDate,
        to_date: toDate,
        is_half_day: isHalfDay || false,
        total_days: totalDays,
        reason,
        status: 'Pending',
      }])
      .select()
      .single();

    if (error) throw error;

    // The people who can act on it need to know it is waiting.
    await notifyRoles(['team-leader', 'admin', 'partner'], 'leave',
      'Leave request awaiting approval',
      `${resolvedName} — ${totalDays} day${Number(totalDays) === 1 ? '' : 's'} from ${fromDate}`);
    await broadcastChange('users');

    return c.json({ success: true, data });
  } catch (error: any) {
    console.log('Error applying for leave:', error);
    return c.json({
      success: false,
      error: 'Failed to apply for leave',
      details: error?.message || String(error),
    }, 500);
  }
});

// Get user's leave applications
app.get('/make-server-0abfa7cf/leave/user/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');

    const { data, error } = await supabase
      .from('leave_applications')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching leave applications:', error);
    return c.json({ success: false, error: 'Failed to fetch leave applications' }, 500);
  }
});

// Get pending leave applications
app.get('/make-server-0abfa7cf/leave/pending', async (c) => {
  try {
    const { data, error } = await supabase
      .from('leave_applications')
      .select(`
        *,
        users!leave_applications_user_id_fkey (name, email)
      `)
      .eq('status', 'Pending')
      .order('created_at', { ascending: false });

    if (error) throw error;

    const enrichedData = (data || []).map(leave => ({
      ...leave,
      userName: leave.users?.name || 'Unknown User',
      userEmail: leave.users?.email || '',
    }));

    return c.json({ success: true, data: enrichedData });
  } catch (error) {
    console.log('Error fetching pending leaves:', error);
    return c.json({ success: false, error: 'Failed to fetch pending leaves' }, 500);
  }
});

// Approve leave
app.put('/make-server-0abfa7cf/leave/:leaveId/approve', async (c) => {
  try {
    const leaveId = c.req.param('leaveId');
    const body = await c.req.json();
    const { approverId, comments } = body;

    // Get leave details first
    const { data: leaveData } = await supabase
      .from('leave_applications')
      .select('*')
      .eq('id', leaveId)
      .single();

    // Update leave status
    const { data, error } = await supabase
      .from('leave_applications')
      .update({
        status: 'Approved',
        approved_by_id: approverId,
        approved_at: new Date().toISOString(),
      })
      .eq('id', leaveId)
      .select()
      .single();

    if (error) throw error;

    // Deduct from leave balance
    if (leaveData) {
      const balanceField =
        leaveData.leave_type === 'CL' ? 'casual_leave_balance' :
        leaveData.leave_type === 'SL' ? 'sick_leave_balance' :
        'earned_leave_balance';

      await supabase
        .from('leave_balance')
        .update({
          [balanceField]: supabase.rpc('decrement_balance', {
            user_id: leaveData.user_id,
            field: balanceField,
            amount: leaveData.total_days
          })
        })
        .eq('user_id', leaveData.user_id)
        .eq('year', new Date().getFullYear());
    }

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error approving leave:', error);
    return c.json({ success: false, error: 'Failed to approve leave' }, 500);
  }
});

// Reject leave
app.put('/make-server-0abfa7cf/leave/:leaveId/reject', async (c) => {
  try {
    const leaveId = c.req.param('leaveId');
    const body = await c.req.json();
    const { approverId, rejectionReason, comments } = body;

    const { data, error } = await supabase
      .from('leave_applications')
      .update({
        status: 'Rejected',
        approved_by_id: approverId,
        rejection_reason: rejectionReason,
        approved_at: new Date().toISOString(),
      })
      .eq('id', leaveId)
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error rejecting leave:', error);
    return c.json({ success: false, error: 'Failed to reject leave' }, 500);
  }
});

// Get leave balance
app.get('/make-server-0abfa7cf/leave/balance/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');
    const year = new Date().getFullYear();

    const { data, error } = await supabase
      .from('leave_balance')
      .select('*')
      .eq('user_id', userId)
      .eq('year', year)
      .single();

    if (error) {
      // If no balance record exists, return defaults
      return c.json({
        success: true,
        data: {
          casualLeaveBalance: 10,
          sickLeaveBalance: 7,
          earnedLeaveBalance: 15,
        }
      });
    }

    return c.json({
      success: true,
      data: {
        casualLeaveBalance: data.casual_leave_balance,
        sickLeaveBalance: data.sick_leave_balance,
        earnedLeaveBalance: data.earned_leave_balance,
      }
    });
  } catch (error) {
    console.log('Error fetching leave balance:', error);
    return c.json({ success: false, error: 'Failed to fetch leave balance' }, 500);
  }
});

// ============================================
// TIME LOG
// ============================================

// Log time
app.post('/make-server-0abfa7cf/timelog', async (c) => {
  try {
    const body = await c.req.json();
    const { userId, taskId, taskName, clientName, hours, description, logDate } = body;

    const { data, error } = await supabase
      .from('time_logs')
      .insert([{
        user_id: userId,
        task_id: taskId,
        task_name: taskName,
        client_name: clientName,
        hours,
        description,
        log_date: logDate,
      }])
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error logging time:', error);
    return c.json({ success: false, error: 'Failed to log time' }, 500);
  }
});

// Get user's time logs
app.get('/make-server-0abfa7cf/timelog/user/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');

    const { data, error } = await supabase
      .from('time_logs')
      .select('*')
      .eq('user_id', userId)
      .order('log_date', { ascending: false })
      .limit(100);

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching time logs:', error);
    return c.json({ success: false, error: 'Failed to fetch time logs' }, 500);
  }
});

// ============================================
// ATTENDANCE
// ============================================

// Mark attendance
app.post('/make-server-0abfa7cf/attendance', async (c) => {
  try {
    const body = await c.req.json();
    const { userId, attendanceDate, status, checkInTime, checkOutTime, totalHours, location } = body;

    const { data, error } = await supabase
      .from('attendance')
      .insert([{
        user_id: userId,
        attendance_date: attendanceDate,
        status,
        check_in_time: checkInTime,
        check_out_time: checkOutTime,
        total_hours: totalHours,
        location,
      }])
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error marking attendance:', error);
    return c.json({ success: false, error: 'Failed to mark attendance' }, 500);
  }
});

// Get user's attendance
app.get('/make-server-0abfa7cf/attendance/user/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');

    const { data, error } = await supabase
      .from('attendance')
      .select('*')
      .eq('user_id', userId)
      .order('attendance_date', { ascending: false })
      .limit(100);

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching attendance:', error);
    return c.json({ success: false, error: 'Failed to fetch attendance' }, 500);
  }
});

// ============================================
// DOCUMENTS
// ============================================

// Must match DOCS_MANAGER_EMAILS in src/app/utils/roles.ts.
const DOCS_MANAGER_EMAILS = [
  'caoffice.sahaj@gmail.com', // Rajesh Panchal, documents desk
];

// Partners, directors and admin, plus the documents desk, run Docs Manager.
function canUseDocsManager(actor: any) {
  if (!actor) return false;
  return PRIVILEGED.includes(String(actor.role || '').trim().toLowerCase())
    || DOCS_MANAGER_EMAILS.includes(String(actor.email || '').trim().toLowerCase());
}

app.get('/make-server-0abfa7cf/document-movements', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }

    // The screen needs only the latest movements; the Excel export asks for
    // every row so a date filter can reach back past that window.
    if (c.req.query('all') === '1') {
      const rows = await selectAll(() => supabase
        .from('document_movements')
        .select('*')
        .order('recorded_at', { ascending: false })
        .order('id', { ascending: false }));
      return c.json({ success: true, data: rows });
    }

    const { data, error } = await supabase
      .from('document_movements')
      .select('*')
      .order('recorded_at', { ascending: false })
      .limit(500);
    if (error) throw error;
    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching document movements:', error);
    return c.json({ success: false, error: 'Failed to fetch document movements' }, 500);
  }
});

app.get('/make-server-0abfa7cf/document-movements/client/:clientId', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }

    const { data, error } = await supabase
      .from('document_movements')
      .select('*')
      .eq('client_id', c.req.param('clientId'))
      .order('recorded_at', { ascending: false });
    if (error) throw error;
    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching client document history:', error);
    return c.json({ success: false, error: 'Failed to fetch client document history' }, 500);
  }
});

app.post('/make-server-0abfa7cf/document-movements', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }

    const body = await c.req.json();
    const clientId = String(body.clientId || '');
    const direction = String(body.direction || '').toUpperCase();
    let documentType = String(body.documentType || '').trim();
    const transferMethod = String(body.transferMethod || '').trim();
    const details = String(body.details || '').trim();
    const sourceInId = body.sourceInId == null || body.sourceInId === '' ? null : Number(body.sourceInId);
    if (!clientId || !['IN', 'OUT'].includes(direction) || !transferMethod || (sourceInId == null && !documentType)) {
      return c.json({ success: false, error: 'Client, direction, document type and transfer method are required' }, 400);
    }
    if (sourceInId !== null && (direction !== 'OUT' || !Number.isSafeInteger(sourceInId))) {
      return c.json({ success: false, error: 'Invalid source document' }, 400);
    }

    const { data: client, error: clientError } = await supabase
      .from('clients')
      .select('id, name')
      .eq('id', clientId)
      .single();
    if (clientError || !client) return c.json({ success: false, error: 'Client not found' }, 404);

    if (sourceInId !== null) {
      const { data: source, error: sourceError } = await supabase
        .from('document_movements')
        .select('id, client_id, direction, document_type')
        .eq('id', sourceInId)
        .eq('client_id', client.id)
        .eq('direction', 'IN')
        .maybeSingle();
      if (sourceError) throw sourceError;
      if (!source) return c.json({ success: false, error: 'The selected incoming document was not found' }, 404);

      const { data: existingOut, error: existingOutError } = await supabase
        .from('document_movements')
        .select('id')
        .eq('source_in_id', sourceInId)
        .maybeSingle();
      if (existingOutError) throw existingOutError;
      if (existingOut) return c.json({ success: false, error: 'This document has already been marked out' }, 409);
      documentType = source.document_type;
    }

    const { data, error } = await supabase
      .from('document_movements')
      .insert({
        client_id: client.id,
        client_name: client.name,
        direction,
        document_type: documentType,
        transfer_method: transferMethod,
        details,
        source_in_id: sourceInId,
        recorded_by_id: actor.id,
        recorded_by_name: actor.name,
      })
      .select()
      .single();
    if (error?.code === '23505' && sourceInId !== null) {
      return c.json({ success: false, error: 'This document has already been marked out' }, 409);
    }
    if (error) throw error;
    await broadcastChange('document-movements');
    return c.json({ success: true, data }, 201);
  } catch (error) {
    console.log('Error recording document movement:', error);
    return c.json({ success: false, error: 'Failed to record document movement' }, 500);
  }
});

// Remove an In/Out entry recorded by mistake. Deleting an Out puts its In back
// "in the office"; deleting an In leaves any Out recorded against it standing
// on its own (source_in_id is ON DELETE SET NULL).
app.delete('/make-server-0abfa7cf/document-movements/:id', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id)) return c.json({ success: false, error: 'Entry not found' }, 404);
    const { data, error } = await supabase
      .from('document_movements')
      .delete()
      .eq('id', id)
      .select('id, client_name, direction, document_type, recorded_at');
    if (error) throw error;
    if (!data?.length) return c.json({ success: false, error: 'Entry not found' }, 404);
    console.log(`Document movement deleted by ${actor.name}:`, JSON.stringify(data[0]));
    await broadcastChange('document-movements');
    return c.json({ success: true });
  } catch (error) {
    console.log('Error deleting document movement:', error);
    return c.json({ success: false, error: 'Failed to delete the entry' }, 500);
  }
});

// ============================================
// DSC REGISTER (Docs Manager)
// ============================================
// Table: supabase/sql/add-dsc-register.sql. Token passwords are never in the
// list response; an admin fetches one at a time from /:id/password.

const DSC_LIST_COLUMNS = 'id, holder_name, company_name, client_id, dsc_class, expiry_date, notes, needs_review, review_note, source, created_at, updated_at, updated_by_name, password';

function dscRowForList(row: any) {
  const { password, ...rest } = row;
  return { ...rest, has_password: Boolean(password) };
}

function dscFields(body: any) {
  const fields: Record<string, any> = {};
  const text = (key: string, column: string) => {
    if (body[key] !== undefined) fields[column] = String(body[key] ?? '').trim();
  };
  text('holderName', 'holder_name');
  text('companyName', 'company_name');
  text('dscClass', 'dsc_class');
  text('notes', 'notes');
  text('reviewNote', 'review_note');
  if (body.clientId !== undefined) fields.client_id = body.clientId ? String(body.clientId) : null;
  if (body.expiryDate !== undefined) {
    const value = String(body.expiryDate || '');
    if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('INVALID_DATE');
    fields.expiry_date = value || null;
  }
  if (body.needsReview !== undefined) fields.needs_review = Boolean(body.needsReview);
  return fields;
}

app.get('/make-server-0abfa7cf/dsc-register', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }
    const [rows, movements] = await Promise.all([
      selectAll(() => supabase
        .from('dsc_register')
        .select(DSC_LIST_COLUMNS)
        .order('id', { ascending: true })),
      // Tolerate a database that has not run the dsc_movements SQL yet: the
      // register still lists, just without In/Out status.
      selectAll(() => supabase
        .from('dsc_movements')
        .select('*')
        .order('recorded_at', { ascending: false })
        .order('id', { ascending: false }))
        .catch((error: any) => {
          console.log('DSC movements unavailable:', error?.message || error);
          return [];
        }),
    ]);
    // Newest first, so the first movement seen for a DSC is its current state.
    const latest = new Map<string, any>();
    movements.forEach((m: any) => { if (!latest.has(String(m.dsc_id))) latest.set(String(m.dsc_id), m); });
    return c.json({
      success: true,
      data: rows.map((row: any) => ({ ...dscRowForList(row), last_movement: latest.get(String(row.id)) || null })),
    });
  } catch (error) {
    console.log('Error fetching DSC register:', error);
    return c.json({ success: false, error: 'Failed to fetch DSC register' }, 500);
  }
});

app.get('/make-server-0abfa7cf/dsc-register/:id/password', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!actor || String(actor.role || '').toLowerCase() !== 'admin') {
      return c.json({ success: false, error: 'Only admins can view DSC passwords' }, 403);
    }
    const { data, error } = await supabase
      .from('dsc_register')
      .select('password')
      .eq('id', c.req.param('id'))
      .maybeSingle();
    if (error) throw error;
    if (!data) return c.json({ success: false, error: 'DSC not found' }, 404);
    return c.json({ success: true, data: { password: data.password || '' } });
  } catch (error) {
    console.log('Error fetching DSC password:', error);
    return c.json({ success: false, error: 'Failed to fetch DSC password' }, 500);
  }
});

app.post('/make-server-0abfa7cf/dsc-register', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }
    const body = await c.req.json();
    const fields = dscFields(body);
    if (!fields.holder_name) return c.json({ success: false, error: 'Holder name is required' }, 400);
    const { data, error } = await supabase
      .from('dsc_register')
      .insert({ ...fields, password: String(body.password ?? ''), updated_by_name: actor.name })
      .select(DSC_LIST_COLUMNS)
      .single();
    if (error) throw error;
    await broadcastChange('dsc-register');
    return c.json({ success: true, data: dscRowForList(data) }, 201);
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_DATE') {
      return c.json({ success: false, error: 'Expiry date is not valid' }, 400);
    }
    console.log('Error adding DSC:', error);
    return c.json({ success: false, error: 'Failed to add DSC' }, 500);
  }
});

app.put('/make-server-0abfa7cf/dsc-register/:id', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }
    const body = await c.req.json();
    const fields = dscFields(body);
    if (fields.holder_name === '') return c.json({ success: false, error: 'Holder name is required' }, 400);
    // Only admins can see a password, so only admins can change one.
    if (body.password !== undefined) {
      if (String(actor.role || '').toLowerCase() !== 'admin') {
        return c.json({ success: false, error: 'Only admins can change DSC passwords' }, 403);
      }
      fields.password = String(body.password ?? '');
    }
    const { data, error } = await supabase
      .from('dsc_register')
      .update({ ...fields, updated_at: new Date().toISOString(), updated_by_name: actor.name })
      .eq('id', c.req.param('id'))
      .select(DSC_LIST_COLUMNS)
      .maybeSingle();
    if (error) throw error;
    if (!data) return c.json({ success: false, error: 'DSC not found' }, 404);
    await broadcastChange('dsc-register');
    return c.json({ success: true, data: dscRowForList(data) });
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_DATE') {
      return c.json({ success: false, error: 'Expiry date is not valid' }, 400);
    }
    console.log('Error updating DSC:', error);
    return c.json({ success: false, error: 'Failed to update DSC' }, 500);
  }
});

app.get('/make-server-0abfa7cf/dsc-register/:id/movements', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }
    const { data, error } = await supabase
      .from('dsc_movements')
      .select('*')
      .eq('dsc_id', c.req.param('id'))
      .order('recorded_at', { ascending: false })
      .order('id', { ascending: false });
    if (error) throw error;
    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching DSC movements:', error);
    return c.json({ success: false, error: 'Failed to fetch DSC In/Out history' }, 500);
  }
});

app.post('/make-server-0abfa7cf/dsc-register/:id/movements', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }
    const body = await c.req.json();
    const direction = String(body.direction || '').toUpperCase();
    const transferMethod = String(body.transferMethod || '').trim();
    const details = String(body.details || '').trim();
    if (!['IN', 'OUT'].includes(direction) || !transferMethod) {
      return c.json({ success: false, error: 'Direction and how it was received / sent are required' }, 400);
    }
    const { data: dsc, error: dscError } = await supabase
      .from('dsc_register').select('id').eq('id', c.req.param('id')).maybeSingle();
    if (dscError) throw dscError;
    if (!dsc) return c.json({ success: false, error: 'DSC not found' }, 404);

    const { data, error } = await supabase
      .from('dsc_movements')
      .insert({
        dsc_id: dsc.id,
        direction,
        transfer_method: transferMethod,
        details,
        recorded_by_id: actor.id,
        recorded_by_name: actor.name,
      })
      .select()
      .single();
    if (error) throw error;
    await broadcastChange('dsc-register');
    return c.json({ success: true, data }, 201);
  } catch (error) {
    console.log('Error recording DSC movement:', error);
    return c.json({ success: false, error: 'Failed to record DSC In/Out' }, 500);
  }
});

// Remove a DSC In/Out entry recorded by mistake. The token's status falls back
// to the entry before it.
app.delete('/make-server-0abfa7cf/dsc-register/:id/movements/:movementId', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }
    const dscId = Number(c.req.param('id'));
    const movementId = Number(c.req.param('movementId'));
    if (!Number.isSafeInteger(dscId) || !Number.isSafeInteger(movementId)) {
      return c.json({ success: false, error: 'Entry not found' }, 404);
    }
    const { data, error } = await supabase
      .from('dsc_movements')
      .delete()
      .eq('id', movementId)
      .eq('dsc_id', dscId)
      .select('id, dsc_id, direction, recorded_at');
    if (error) throw error;
    if (!data?.length) return c.json({ success: false, error: 'Entry not found' }, 404);
    console.log(`DSC movement deleted by ${actor.name}:`, JSON.stringify(data[0]));
    await broadcastChange('dsc-register');
    return c.json({ success: true });
  } catch (error) {
    console.log('Error deleting DSC movement:', error);
    return c.json({ success: false, error: 'Failed to delete the entry' }, 500);
  }
});

app.delete('/make-server-0abfa7cf/dsc-register/:id', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    // Anyone who runs Docs Manager can remove a DSC entered by mistake.
    if (!canUseDocsManager(actor)) {
      return c.json({ success: false, error: 'You do not have access to the Document Register' }, 403);
    }
    const { error } = await supabase.from('dsc_register').delete().eq('id', c.req.param('id'));
    if (error) throw error;
    await broadcastChange('dsc-register');
    return c.json({ success: true });
  } catch (error) {
    console.log('Error deleting DSC:', error);
    return c.json({ success: false, error: 'Failed to delete DSC' }, 500);
  }
});

// Upload document
app.post('/make-server-0abfa7cf/documents', async (c) => {
  try {
    const body = await c.req.json();
    const { clientId, documentName, documentType, financialYear, filePath } = body;

    const { data, error } = await supabase
      .from('documents')
      .insert([{
        client_id: clientId,
        document_name: documentName,
        document_type: documentType,
        financial_year: financialYear,
        file_path: filePath,
      }])
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error uploading document:', error);
    return c.json({ success: false, error: 'Failed to upload document' }, 500);
  }
});

// Get client's documents
app.get('/make-server-0abfa7cf/documents/client/:clientId', async (c) => {
  try {
    const clientId = c.req.param('clientId');

    const { data, error } = await supabase
      .from('documents')
      .select('*')
      .eq('client_id', clientId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching documents:', error);
    return c.json({ success: false, error: 'Failed to fetch documents' }, 500);
  }
});

// ============================================
// QUERIES
// ============================================

// Create query
app.post('/make-server-0abfa7cf/queries', async (c) => {
  try {
    const body = await c.req.json();
    const { clientId, queryType, subject, description, priority, status } = body;

    const { data, error } = await supabase
      .from('queries')
      .insert([{
        client_id: clientId,
        query_type: queryType,
        subject,
        description,
        priority,
        status: status || 'Open',
      }])
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error creating query:', error);
    return c.json({ success: false, error: 'Failed to create query' }, 500);
  }
});

// Get client's queries
app.get('/make-server-0abfa7cf/queries/client/:clientId', async (c) => {
  try {
    const clientId = c.req.param('clientId');

    const { data, error } = await supabase
      .from('queries')
      .select('*')
      .eq('client_id', clientId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching queries:', error);
    return c.json({ success: false, error: 'Failed to fetch queries' }, 500);
  }
});

// Get query responses
app.get('/make-server-0abfa7cf/queries/:queryId/responses', async (c) => {
  try {
    const queryId = c.req.param('queryId');

    const { data, error } = await supabase
      .from('query_responses')
      .select(`
        *,
        users!query_responses_responded_by_id_fkey (name)
      `)
      .eq('query_id', queryId)
      .order('created_at', { ascending: true });

    if (error) throw error;

    const enrichedData = (data || []).map(resp => ({
      ...resp,
      respondedBy: resp.users?.name || 'Unknown User',
    }));

    return c.json({ success: true, data: enrichedData });
  } catch (error) {
    console.log('Error fetching query responses:', error);
    return c.json({ success: false, error: 'Failed to fetch query responses' }, 500);
  }
});

// Add query response
app.post('/make-server-0abfa7cf/queries/:queryId/responses', async (c) => {
  try {
    const queryId = c.req.param('queryId');
    const body = await c.req.json();
    const { responseText, isInternal } = body;

    const { data, error } = await supabase
      .from('query_responses')
      .insert([{
        query_id: queryId,
        response_text: responseText,
        is_internal: isInternal || false,
      }])
      .select()
      .single();

    if (error) throw error;

    // Update query status to In Progress if it was Open
    await supabase
      .from('queries')
      .update({ status: 'In Progress' })
      .eq('id', queryId)
      .eq('status', 'Open');

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error adding query response:', error);
    return c.json({ success: false, error: 'Failed to add query response' }, 500);
  }
});

// Update query status
app.put('/make-server-0abfa7cf/queries/:queryId/status', async (c) => {
  try {
    const queryId = c.req.param('queryId');
    const body = await c.req.json();
    const { status } = body;

    const { data, error } = await supabase
      .from('queries')
      .update({ status })
      .eq('id', queryId)
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error updating query status:', error);
    return c.json({ success: false, error: 'Failed to update query status' }, 500);
  }
});

// Get tasks for a client (for due dates)
app.get('/make-server-0abfa7cf/tasks/client/:clientId', async (c) => {
  try {
    const clientId = c.req.param('clientId');

    // Get client name first
    const { data: clientData } = await supabase
      .from('clients')
      .select('name')
      .eq('id', clientId)
      .single();

    if (!clientData) {
      return c.json({ success: true, data: [] });
    }

    const { data, error } = await supabase
      .from('tasks')
      .select('*')
      .eq('client', clientData.name)
      .order('target_date', { ascending: true });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching client tasks:', error);
    return c.json({ success: false, error: 'Failed to fetch client tasks' }, 500);
  }
});

// ============================================
// CLIENT INQUIRIES
// ============================================

// Create inquiry
app.post('/make-server-0abfa7cf/inquiries', async (c) => {
  try {
    const body = await c.req.json();
    const { clientName, companyName, contactPerson, mobileNumber, email, workType, notes, expectedTimeline, sourceOfInquiry, status, submittedBy, submittedById } = body;

    const { data, error } = await supabase
      .from('client_inquiries')
      .insert([{
        client_name: clientName,
        company_name: companyName,
        contact_person: contactPerson,
        mobile_number: mobileNumber,
        email,
        work_type: workType,
        notes,
        expected_timeline: expectedTimeline,
        source_of_inquiry: sourceOfInquiry,
        status: status || 'Pending Review',
        submitted_by: submittedBy,
        submitted_by_id: submittedById,
      }])
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error creating inquiry:', error);
    return c.json({ success: false, error: 'Failed to create inquiry' }, 500);
  }
});

// Get pending inquiries
app.get('/make-server-0abfa7cf/inquiries/pending', async (c) => {
  try {
    const { data, error } = await supabase
      .from('client_inquiries')
      .select('*')
      .eq('status', 'Pending Review')
      .order('created_at', { ascending: false });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching pending inquiries:', error);
    return c.json({ success: false, error: 'Failed to fetch pending inquiries' }, 500);
  }
});

// Get all inquiries
app.get('/make-server-0abfa7cf/inquiries', async (c) => {
  try {
    const { data, error } = await supabase
      .from('client_inquiries')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching inquiries:', error);
    return c.json({ success: false, error: 'Failed to fetch inquiries' }, 500);
  }
});

/**
 * Clear finished inquiries off the list, permanently.
 *
 * The ids are the ones the reviewer was shown and agreed to, so an inquiry
 * decided by somebody else meanwhile is not swept up unseen. The status is
 * checked again here so one still pending or on hold can never be deleted.
 */
const CLEARABLE_INQUIRY_STATUSES = ['Approved', 'Converted to Client', 'Rejected'];

app.post('/make-server-0abfa7cf/inquiries/clear', async (c) => {
  try {
    const actor = await activeActor(c.req.query('actedById'));
    if (!actor || !isPrivileged(actor.role)) {
      return c.json({ success: false, error: 'Only partners, directors and admin can clear inquiries' }, 403);
    }

    const { ids } = await c.req.json();
    if (!Array.isArray(ids) || ids.length === 0) {
      return c.json({ success: false, error: 'No inquiries to clear' }, 400);
    }

    // Their messages go with them (ON DELETE CASCADE on inquiry_communications).
    const { data, error } = await supabase
      .from('client_inquiries')
      .delete()
      .in('id', ids)
      .in('status', CLEARABLE_INQUIRY_STATUSES)
      .select('id');

    if (error) throw error;

    await broadcastChange('inquiries');

    return c.json({ success: true, data: { cleared: data?.length || 0 } });
  } catch (error) {
    console.log('Error clearing inquiries:', error);
    return c.json({ success: false, error: 'Failed to clear inquiries' }, 500);
  }
});

// Update inquiry
app.put('/make-server-0abfa7cf/inquiries/:inquiryId', async (c) => {
  try {
    const inquiryId = c.req.param('inquiryId');
    const body = await c.req.json();

    const updates: any = {};
    if (body.clientName !== undefined) updates.client_name = body.clientName;
    if (body.companyName !== undefined) updates.company_name = body.companyName;
    if (body.mobileNumber !== undefined) updates.mobile_number = body.mobileNumber;
    if (body.email !== undefined) updates.email = body.email;
    if (body.workType !== undefined) updates.work_type = body.workType;
    if (body.notes !== undefined) updates.notes = body.notes;

    const { data, error } = await supabase
      .from('client_inquiries')
      .update(updates)
      .eq('id', inquiryId)
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error updating inquiry:', error);
    return c.json({ success: false, error: 'Failed to update inquiry' }, 500);
  }
});

// Update inquiry status
app.put('/make-server-0abfa7cf/inquiries/:inquiryId/status', async (c) => {
  try {
    const inquiryId = c.req.param('inquiryId');
    const body = await c.req.json();
    const { status, reviewedBy, reviewedById, rejectionReason } = body;

    const updates: any = {
      status,
      reviewed_at: new Date().toISOString(),
    };

    if (reviewedBy) updates.reviewed_by = reviewedBy;
    if (reviewedById) updates.reviewed_by_id = reviewedById;
    if (rejectionReason) updates.rejection_reason = rejectionReason;

    const { data, error } = await supabase
      .from('client_inquiries')
      .update(updates)
      .eq('id', inquiryId)
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error updating inquiry status:', error);
    return c.json({ success: false, error: 'Failed to update inquiry status' }, 500);
  }
});

// Get inquiries by user (their own submissions)
app.get('/make-server-0abfa7cf/inquiries/user/:userId', async (c) => {
  try {
    const userId = c.req.param('userId');
    console.log('Getting inquiries for userId:', userId);

    const { data, error } = await supabase
      .from('client_inquiries')
      .select('*')
      .eq('submitted_by_id', userId)
      .order('created_at', { ascending: false });

    if (error) {
      console.log('Error from Supabase:', error);
      throw error;
    }

    console.log(`Found ${data?.length || 0} inquiries for user ${userId}`);
    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching user inquiries:', error);
    return c.json({ success: false, error: 'Failed to fetch user inquiries' }, 500);
  }
});

// Add communication to inquiry
app.post('/make-server-0abfa7cf/inquiries/:inquiryId/communications', async (c) => {
  try {
    const inquiryId = c.req.param('inquiryId');
    const body = await c.req.json();
    const { message, senderId, senderName, senderRole } = body;

    const { data, error } = await supabase
      .from('inquiry_communications')
      .insert([{
        inquiry_id: inquiryId,
        message,
        sender_id: senderId,
        sender_name: senderName,
        sender_role: senderRole,
      }])
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, data });
  } catch (error) {
    console.log('Error adding communication:', error);
    return c.json({ success: false, error: 'Failed to add communication' }, 500);
  }
});

// Get communications for inquiry
app.get('/make-server-0abfa7cf/inquiries/:inquiryId/communications', async (c) => {
  try {
    const inquiryId = c.req.param('inquiryId');

    const { data, error } = await supabase
      .from('inquiry_communications')
      .select('*')
      .eq('inquiry_id', inquiryId)
      .order('created_at', { ascending: true });

    if (error) throw error;

    return c.json({ success: true, data: data || [] });
  } catch (error) {
    console.log('Error fetching communications:', error);
    return c.json({ success: false, error: 'Failed to fetch communications' }, 500);
  }
});

// ============================================
// BILLING RECORDS
// ============================================

// Get all billing records
app.get('/make-server-0abfa7cf/billing-records', async (c) => {
  try {
    const records = await kvStore.getByPrefix('billing:');
    
    console.log('=== FETCHING BILLING RECORDS ===');
    console.log('Raw records count:', records.length);
    
    // KV store returns objects directly, handle both stringified and object formats for backwards compatibility
    const parsedRecords = records
      .map(r => {
        try {
          // If it's already an object, return it
          if (typeof r === 'object' && r !== null) {
            return r;
          }
          // If it's a string, try to parse it
          if (typeof r === 'string') {
            return JSON.parse(r);
          }
          return null;
        } catch (e) {
          console.log('Error parsing record:', e);
          return null;
        }
      })
      .filter(r => r !== null)
      .sort((a, b) => new Date(b.billedAt).getTime() - new Date(a.billedAt).getTime());

    console.log('Parsed records count:', parsedRecords.length);

    /*
     * The division is trimmed to what the reader is entitled to, here, before it
     * leaves the server.
     *
     * Hiding other people's shares in the browser would not hide them: the
     * response is one keypress away in any network tab, and "a partner sees only
     * their own" would be a statement about the interface rather than about who
     * can find out. What a partner is not allowed to see is not sent.
     *
     * Anyone who is neither admin nor a share-holder gets no division at all —
     * the bills themselves are unchanged, since the billing screens are already
     * open to the people who use them.
     */
    const viewerRole = await actorRole(c.req.query('actedById'));
    const viewerId = c.req.query('actedById') || '';
    const seesEverything = isAdminRole(viewerRole);

    const visible = parsedRecords.map((r: any) => {
      const shares = Array.isArray(r.shares) ? r.shares : [];
      if (seesEverything || shares.length === 0) return r;
      const mine = shares.filter((s: any) =>
        s.userId === viewerId || s.userId === 'office-pool');
      // `sharesWithheld` so the screen can say "divided, but not with you"
      // rather than showing a bill that looks as though nobody was credited.
      // A partner who holds nothing on this bill sees nothing of it — the pool
      // alone is not a share in it, so it must not make the bill look like theirs.
      if (!shares.some((s: any) => s.userId === viewerId)) {
        return { ...r, shares: [], sharesWithheld: shares.length };
      }
      return { ...r, shares: mine, sharesWithheld: shares.length - mine.length };
    });

    return c.json({ success: true, data: visible });
  } catch (error) {
    console.log('Error fetching billing records:', error);
    return c.json({ success: false, error: 'Failed to fetch billing records' }, 500);
  }
});

// Create billing record (mark task as billed)
app.post('/make-server-0abfa7cf/billing-records', async (c) => {
  try {
    const body = await c.req.json();
    const { taskId, billNumber, billDate, taxableAmount, remarks, billedBy, billedById } = body;

    /*
     * The division of this bill, checked here rather than trusted.
     *
     * The browser validates the same things and is not evidence of anything —
     * it is the side an ambitious request can simply skip. A division that does
     * not total 100, or that credits somebody who is not a partner or director,
     * would sit in the record looking authoritative and quietly misstate what
     * everyone earned.
     *
     * Rounded to two decimals before comparing: three equal ways is
     * 33.33 + 33.33 + 33.34, and floating point makes even that land a hair off
     * 100 often enough to matter.
     */
    /*
     * The firm's own slice travels in the same list as everybody else's, under
     * a reserved id that belongs to no user.
     *
     * It is a share of the invoice like any other — it simply belongs to the
     * office — so keeping it here means one rule ("the shares total 100") and one
     * shape for every screen to read, rather than a second field that every
     * reader has to remember to add in.
     */
    const OFFICE_POOL_ID = 'office-pool';
    const OFFICE_POOL_NAME = 'Office pool';

    const rawShares = Array.isArray(body.shares) ? body.shares : [];
    let shares: Array<{ userId: string; name: string; percent: number; amount: number }> = [];

    if (rawShares.length > 0) {
      const holders = await supabase
        .from('users')
        .select('id, name, role')
        .in('id', rawShares
          .map((s: any) => String(s.userId || ''))
          .filter((id: string) => id !== OFFICE_POOL_ID));

      const byId = new Map((holders.data || []).map((u: any) => [u.id, u]));
      const total = Math.round(
        rawShares.reduce((sum: number, s: any) => sum + (Number(s.percent) || 0), 0) * 100,
      ) / 100;

      if (total !== 100) {
        return c.json({
          success: false,
          error: `The division must come to 100%. It currently comes to ${total}%.`,
        }, 400);
      }

      for (const s of rawShares) {
        const id = String(s.userId || '');
        const percent = Number(s.percent) || 0;

        // The pool answers to nobody, so there is no user to look up and no
        // privilege to check — only the same bounds as any other share.
        if (id === OFFICE_POOL_ID) {
          if (percent <= 0 || percent > 100) {
            return c.json({ success: false, error: 'The office pool must be above 0 and at most 100' }, 400);
          }
          shares.push({
            userId: OFFICE_POOL_ID,
            name: OFFICE_POOL_NAME,
            percent,
            amount: Math.round((Number(taxableAmount) || 0) * percent) / 100,
          });
          continue;
        }

        const holder = byId.get(id);
        if (!holder) {
          return c.json({ success: false, error: 'A share names somebody who is not on the staff list' }, 400);
        }
        if (!isPrivileged(holder.role)) {
          return c.json({
            success: false,
            error: `${holder.name} is not a partner or director, so cannot hold a share`,
          }, 400);
        }
        if (percent <= 0 || percent > 100) {
          return c.json({ success: false, error: `${holder.name}'s share must be above 0 and at most 100` }, 400);
        }
        shares.push({
          userId: holder.id,
          name: holder.name,
          percent,
          // Rupees to the paisa. Stored, not derived: a correction to the
          // taxable amount later must not silently restate what was divided.
          amount: Math.round((Number(taxableAmount) || 0) * percent) / 100,
        });
      }

      if (new Set(shares.map(s => s.userId)).size !== shares.length) {
        return c.json({ success: false, error: 'The same person appears twice in the division' }, 400);
      }
    }

    console.log('=== CREATE BILLING RECORD ===');
    console.log('Task ID:', taskId);
    console.log('Bill Number:', billNumber);
    console.log('Taxable Amount:', taxableAmount);
    console.log('Request body:', JSON.stringify(body, null, 2));

    // Validate required fields
    if (!taskId || !billNumber || !billedBy || !billedById) {
      return c.json({ 
        success: false, 
        error: 'Missing required fields: taskId, billNumber, billedBy, billedById are required' 
      }, 400);
    }

    // Validate taxableAmount
    if (taxableAmount === undefined || taxableAmount === null || isNaN(taxableAmount)) {
      return c.json({ 
        success: false, 
        error: 'Taxable Amount is required and must be a valid number' 
      }, 400);
    }

    // Get the task details
    const { data: task, error: taskError } = await supabase
      .from('tasks')
      .select('*')
      .eq('id', taskId)
      .single();

    if (taskError || !task) {
      console.log('=== TASK FETCH ERROR ===');
      console.log('Task error:', taskError);
      console.log('Error message:', taskError?.message);
      console.log('Error code:', taskError?.code);
      console.log('Error details:', taskError?.details);
      console.log('Error hint:', taskError?.hint);
      return c.json({ 
        success: false, 
        error: 'Task not found',
        details: taskError?.message || 'Task does not exist',
        code: taskError?.code || '',
        hint: taskError?.hint || ''
      }, 404);
    }

    console.log('Task found:', task.id, task.task, 'Status:', task.status);

    // Check if task is in "Pending for Billing" status
    if (task.status !== 'Pending for Billing') {
      return c.json({ 
        success: false, 
        error: `Task must be in "Pending for Billing" status. Current status: ${task.status}` 
      }, 400);
    }

    // Raising the bill is the last step of the lifecycle, so the task lands on
    // 'Billed' — the terminal state. completion_date is stamped here because
    // nothing else sets it, leaving billing reports without a date.
    console.log('Updating task status to Billed...');
    const { data: updatedTask, error: updateError } = await supabase
      .from('tasks')
      .update({ 
        status: 'Billed',
        billed_by_id: billedById,
        billed_by_name: billedBy,
        completion_date: new Date().toISOString().split('T')[0],
        updated_at: new Date().toISOString()
      })
      .eq('id', taskId)
      .select()
      .single();

    if (updateError) {
      console.log('=== TASK UPDATE ERROR ===');
      console.log('Update error:', updateError);
      console.log('Error message:', updateError?.message);
      console.log('Error code:', updateError?.code);
      console.log('Error details:', updateError?.details);
      console.log('Error hint:', updateError?.hint);
      
      return c.json({
        success: false,
        error: 'Failed to update task status',
        details: updateError?.message || 'Unknown database error',
        code: updateError?.code || '',
        hint: updateError?.hint || '',
        dbDetails: updateError?.details || ''
      }, 500);
    }

    console.log('Task updated successfully:', updatedTask.id);

    // Create billing record
    const billingId = `billing:${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const billingRecord = {
      id: billingId,
      taskId: task.id,
      clientName: task.client,
      taskName: task.task,
      category: task.category,
      assignedTo: task.assigned_to,
      assignedToId: task.assigned_to_id,
      completionDate: task.completion_date,
      billNumber,
      billDate: billDate || new Date().toISOString().split('T')[0],
      taxableAmount: taxableAmount || 0,
      remarks: remarks || '',
      billedBy,
      billedById,
      billedAt: new Date().toISOString(),
      budgetedFee: task.budgeted_fee || 0,
      hoursLogged: task.hours_logged || 0,
      // Vestigial: payment tracking was removed and revenue is recognised when
      // the invoice is raised. Written only so older readers of these records
      // still find the field they expect.
      paymentStatus: 'Paid',
      paymentDate: null,
      paidAmount: 0,
      paidBy: null,
      paidById: null,
      /*
       * How this bill is divided between the partners and directors.
       *
       * Kept on the bill rather than in a table of its own, because a bill here
       * is a document and not a row — there is nothing to point a foreign key
       * at. It earns its place anyway: the division and the amount it divides
       * are written in one operation and cannot drift, and the split a bill was
       * raised under stays with it however the firm's arrangements change
       * later.
       *
       * Each entry carries the name and the rupee amount as well as the
       * percentage. Denormalised on purpose — a bill is a historical record, and
       * it should still read correctly when somebody has since left or the
       * taxable amount has been corrected.
       */
      shares,
    };

    console.log('Storing billing record in KV store...');
    console.log('Billing record:', JSON.stringify(billingRecord, null, 2));
    
    // Store in KV store (don't stringify - kvStore handles that)
    try {
      await kvStore.set(billingId, billingRecord);
      console.log('Billing record created successfully:', billingId);

      // Billing closes the task out, so the people who carried it need telling:
      // whoever did the work, and whoever approved it (skipped when they are
      // the same person, or when they are the one raising the bill).
      const billedLabel = taskLabel(task);
      const billMsg = `${billedLabel} · Bill ${billNumber}`;
      const told = new Set<string>([billedById]);
      for (const uid of [task.assigned_to_id, task.approver_id]) {
        if (uid && !told.has(uid)) {
          told.add(uid);
          await notifyUser(uid, 'task', 'Task billed', billMsg);
        }
      }
      await broadcastChange('billing');
      await broadcastChange('tasks');
    } catch (kvError: any) {
      console.log('=== KV STORE ERROR ===');
      console.log('KV Error type:', typeof kvError);
      console.log('KV Error:', kvError);
      console.log('KV Error message:', kvError?.message);
      console.log('KV Error stack:', kvError?.stack);
      
      throw new Error(`Failed to store billing record: ${kvError?.message || String(kvError)}`);
    }

    return c.json({ 
      success: true, 
      data: billingRecord,
      message: 'Task marked as billed successfully'
    });
  } catch (error: any) {
    console.log('=== CATCH BLOCK ERROR ===');
    console.log('Error type:', typeof error);
    console.log('Error name:', error?.name);
    console.log('Error message:', error?.message);
    console.log('Error stack:', error?.stack);
    console.log('Full error object:', error);
    
    // Extract detailed error information and ensure everything is stringified properly
    const errorMessage = error?.message || error?.msg || 'Unknown error';
    const errorCode = error?.code || '';
    
    // Handle details that might be an object
    let errorDetails = '';
    if (error?.details) {
      errorDetails = typeof error.details === 'object' 
        ? JSON.stringify(error.details) 
        : String(error.details);
    }
    
    // Handle hint that might be an object  
    let errorHint = '';
    if (error?.hint) {
      errorHint = typeof error.hint === 'object'
        ? JSON.stringify(error.hint)
        : String(error.hint);
    }
    
    return c.json({ 
      success: false, 
      error: 'Failed to create billing record', 
      message: errorMessage,
      code: errorCode,
      details: errorDetails,
      hint: errorHint
    }, 500);
  }
});

// Get billing record by ID
app.get('/make-server-0abfa7cf/billing-records/:recordId', async (c) => {
  try {
    const recordId = c.req.param('recordId');
    const record = await kvStore.get(recordId);

    if (!record) {
      return c.json({ success: false, error: 'Billing record not found' }, 404);
    }

    // Handle both stringified and object formats for backwards compatibility
    let parsedRecord = record;
    if (typeof record === 'string') {
      parsedRecord = JSON.parse(record);
    }

    return c.json({ success: true, data: parsedRecord });
  } catch (error) {
    console.log('Error fetching billing record:', error);
    return c.json({ success: false, error: 'Failed to fetch billing record' }, 500);
  }
});

// Mark a billing record as paid — the step that turns an invoice into revenue
app.post('/make-server-0abfa7cf/billing-records/:recordId/mark-paid', async (c) => {
  try {
    const recordId = c.req.param('recordId');
    const body = await c.req.json();
    const { paymentDate, paidAmount, paidBy, paidById } = body;

    const record = await kvStore.get(recordId);
    if (!record) {
      return c.json({ success: false, error: 'Billing record not found' }, 404);
    }

    const billingData = typeof record === 'string' ? JSON.parse(record) : record;

    if (billingData.paymentStatus === 'Paid') {
      return c.json({ success: false, error: 'This invoice is already marked as paid' }, 400);
    }

    const updated = {
      ...billingData,
      paymentStatus: 'Paid',
      paymentDate: paymentDate || new Date().toISOString().split('T')[0],
      // Default to the invoiced amount so the common case needs no re-entry.
      paidAmount: paidAmount !== undefined && paidAmount !== null
        ? paidAmount
        : (billingData.taxableAmount || 0),
      paidBy: paidBy || null,
      paidById: paidById || null,
      paidAt: new Date().toISOString(),
    };

    await kvStore.set(recordId, updated);

    return c.json({ success: true, data: updated, message: 'Payment recorded successfully' });
  } catch (error: any) {
    console.log('Error marking billing record as paid:', error);
    return c.json({
      success: false,
      error: 'Failed to record payment',
      details: error?.message || String(error),
    }, 500);
  }
});

// Delete billing record (admin only)
app.delete('/make-server-0abfa7cf/billing-records/:recordId', async (c) => {
  try {
    const recordId = c.req.param('recordId');
    
    // Get the record first to get task ID
    const record = await kvStore.get(recordId);
    if (!record) {
      return c.json({ success: false, error: 'Billing record not found' }, 404);
    }

    // kvStore.get returns the jsonb column already parsed, so calling
    // JSON.parse on it throws and the whole delete fell into the catch below —
    // deleting a billing record never once worked. Every other handler already
    // guards on the type; this one did not.
    const billingData = typeof record === 'string' ? JSON.parse(record) : record;

    /*
     * The bill is withdrawn, not sent back.
     *
     * This exists for Accounts having invoiced the wrong task. Returning it to
     * 'Pending for Billing' would put it straight back in their queue as work
     * still to invoice, which is the opposite of what removing the bill means —
     * they would raise it again, or spend the rest of the year stepping over it.
     *
     * So the task lands on 'Completed': the work was done, it simply has no
     * invoice against it. Its completion date stays, because that is still when
     * the work finished; only the billing is undone.
     */
    await supabase
      .from('tasks')
      .update({ status: 'Completed' })
      .eq('id', billingData.taskId);

    // Delete the billing record
    await kvStore.del(recordId);

    await broadcastChange('billing');
    await broadcastChange('tasks');

    return c.json({ success: true, message: 'Billing record deleted successfully' });
  } catch (error) {
    console.log('Error deleting billing record:', error);
    return c.json({ success: false, error: 'Failed to delete billing record' }, 500);
  }
});

// ============================================
// CLIENT UPLOADS
// ============================================
// Clients send invoices and other documents through a private link
// (/upload/<token>); staff see them in Client Uploads and on the client's
// tasks. Tables and bucket: supabase/migrations/20261209000000_add_client_uploads.sql.
// Separate from the Document Register above, which stores no files.
//
// Files go straight from the browser to the private bucket on a signed upload
// URL issued here, so they never pass through this function. Staff open them
// on short-lived signed URLs, after the access check.
//
// Who sees what: partners, directors and admin see every client. Other staff
// see the clients they have (or had) a task for.

const UPLOAD_BUCKET = 'client-uploads';
const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
// Must match UPLOAD_EXTENSIONS in src/app/utils/clientUploads.ts.
const UPLOAD_EXTENSIONS = ['csv', 'doc', 'docx', 'heic', 'heif', 'jpeg', 'jpg', 'pdf', 'png', 'webp', 'xls', 'xlsx', 'zip'];
const UPLOAD_CATEGORIES = ['sales', 'purchase', 'bank', 'expense', 'other'];
const UPLOAD_CATEGORY_LABELS: Record<string, string> = {
  sales: 'Sales invoices', purchase: 'Purchase invoices', bank: 'Bank statements',
  expense: 'Expense bills', other: 'Other documents',
};
// 'Processed' is shown as "Completed"; the stored name predates the In progress step.
const UPLOAD_STATUSES = ['New', 'In progress', 'Processed', 'Query raised'];
const UPLOAD_PERIOD_RE = /^[0-9]{4}-(0[1-9]|1[0-2])$/;
const UPLOAD_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** YYYY-MM in India, `offset` months from now. */
function indiaMonth(offset = 0): string {
  const now = new Date(Date.now() + 5.5 * 3600 * 1000);
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

const periodLabel = (period: string) =>
  `${UPLOAD_MONTHS[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;

/** A client may file against this month or any of the twelve before it. */
const clientMayUsePeriod = (period: string) =>
  UPLOAD_PERIOD_RE.test(period) && period <= indiaMonth(0) && period >= indiaMonth(-12);

/** Storage keys accept a narrow character set; client ids carry a colon. */
const storageSafe = (value: string) => value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120) || 'file';

const fileExtension = (name: string) => (name.split('.').pop() || '').toLowerCase();

/** For ilike: match the whole string literally, case-insensitively. */
const ilikeExact = (value: string) => value.trim().replace(/[\\%_]/g, m => `\\${m}`);

function newUploadToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}

/** The client behind an upload link, or null when the link is unknown or switched off. */
async function clientForUploadToken(token: string) {
  if (!token || token.length < 20) return null;
  const { data: link } = await supabase.from('client_upload_links')
    .select('client_id, active').eq('token', token).maybeSingle();
  if (!link?.active) return null;
  const { data: client } = await supabase.from('clients')
    .select('id, name').eq('id', link.client_id).maybeSingle();
  return client || null;
}

/**
 * Who may use Client Uploads: admin, partners and directors (who rank with
 * partners). To open it to more staff, add their roles here AND to
 * CLIENT_UPLOADS_ROLES in src/app/utils/roles.ts. The per-client narrowing
 * below still applies.
 */
const CLIENT_UPLOADS_ROLES = ['admin', 'partner', 'director'];

/** A signed-in member of staff allowed into Client Uploads, read from the database. */
async function uploadStaff(c: any) {
  const actor = await activeActor(c.req.query('actedById'));
  if (!actor || !CLIENT_UPLOADS_ROLES.includes(String(actor.role || '').trim().toLowerCase())) return null;
  return actor;
}

/** Client ids this staff member may see; null means every client. */
async function uploadClientScope(actor: any): Promise<Set<string> | null> {
  if (isPrivileged(actor.role)) return null;
  const tasks = await selectAll<any>(() => supabase.from('tasks')
    .select('id, client').eq('assigned_to_id', actor.id).order('id'));
  const names = new Set(tasks.map(t => String(t.client || '').trim().toLowerCase()).filter(Boolean));
  if (!names.size) return new Set();
  const clients = await selectAll<any>(() => supabase.from('clients').select('id, name').order('id'));
  return new Set(clients.filter(cl => names.has(String(cl.name || '').trim().toLowerCase())).map(cl => cl.id));
}

const inScope = (scope: Set<string> | null, clientId: string) => scope === null || scope.has(clientId);

/** Rows of `table` whose `column` is in `values`, fetched in chunks to keep URLs short. */
async function selectIn<T = any>(table: string, columns: string, column: string, values: string[]): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < values.length; i += 150) {
    const { data, error } = await supabase.from(table).select(columns).in(column, values.slice(i, i + 150));
    if (error) throw error;
    out.push(...((data || []) as T[]));
  }
  return out;
}

/**
 * Who hears about a client's uploads: whoever holds an open task for the
 * client; failing that, the partners and admin, so nothing lands unseen.
 */
async function uploadRecipients(clientName: string): Promise<string[]> {
  const { data } = await supabase.from('tasks')
    .select('assigned_to_id, status').ilike('client', ilikeExact(clientName));
  const ids = new Set((data || [])
    .filter((t: any) => t.assigned_to_id && !['Completed', 'Billed'].includes(t.status))
    .map((t: any) => String(t.assigned_to_id)));
  if (ids.size) return [...ids];
  const { data: partners } = await supabase.from('users').select('id')
    .in('role', ['admin', 'partner', 'director', 'Admin', 'Partner', 'Director']).eq('status', 'Active');
  return (partners || []).map((u: any) => u.id);
}

/**
 * One notification per person per client, kept up to date, rather than one per
 * file: a client sending twenty invoices should not ring twenty times. Once the
 * person has read it, the next upload starts a fresh one.
 */
async function notifyNewUploads(client: { id: string; name: string }) {
  try {
    const { count } = await supabase.from('client_uploads')
      .select('id', { count: 'exact', head: true }).eq('client_id', client.id).eq('status', 'New');
    const n = count || 0;
    const title = `New documents from ${client.name}`;
    const message = `${n} new ${n === 1 ? 'file is' : 'files are'} waiting in Client Uploads.`;
    for (const userId of await uploadRecipients(client.name)) {
      const { data: existing } = await supabase.from('notifications').select('id')
        .eq('user_id', userId).eq('type', 'client-upload').eq('title', title).eq('is_read', false).limit(1);
      if (existing?.length && !LOCAL_TEST) {
        await supabase.from('notifications').update({ message }).eq('id', existing[0].id);
      } else {
        await notifyUser(userId, 'client-upload', title, message, { tag: `client-upload-${client.id}` });
      }
    }
    await broadcastChange('notifications');
  } catch (e) {
    console.log('notifyNewUploads failed:', e);
  }
}

function uploadRowForClient(row: any) {
  return {
    fileName: row.file_name,
    category: row.category,
    sizeBytes: row.size_bytes,
    uploadedAt: row.uploaded_at,
  };
}

// ---- Public: the client's upload page --------------------------------------
// No login: the token in the link is the credential. Nothing here returns a
// file, only the names of what the client has already sent.

app.get('/make-server-0abfa7cf/client-upload/:token', async (c) => {
  try {
    const client = await clientForUploadToken(c.req.param('token'));
    if (!client) return c.json({ success: false, code: 'LINK_INVALID', error: 'This upload link is not valid or has been switched off. Please ask the office for a new link.' }, 404);

    const period = String(c.req.query('period') || indiaMonth(0));
    if (!clientMayUsePeriod(period)) return c.json({ success: false, error: 'Choose a month from the last year.' }, 400);

    const [{ data: files, error }, { data: state }] = await Promise.all([
      supabase.from('client_uploads').select('file_name, category, size_bytes, uploaded_at')
        .eq('client_id', client.id).eq('period', period).order('uploaded_at', { ascending: false }),
      supabase.from('client_upload_periods').select('status, confirmed_at')
        .eq('client_id', client.id).eq('period', period).maybeSingle(),
    ]);
    if (error) throw error;

    return c.json({
      success: true,
      data: {
        clientName: client.name,
        period,
        periodStatus: state?.status || 'open',
        confirmedAt: state?.confirmed_at || null,
        files: (files || []).map(uploadRowForClient),
      },
    });
  } catch (error) {
    console.log('Error reading client upload page:', error);
    return c.json({ success: false, error: 'Something went wrong. Please try again.' }, 500);
  }
});

// Step 1 of a file: check it, then hand back a one-time signed upload URL.
app.post('/make-server-0abfa7cf/client-upload/:token/start', async (c) => {
  try {
    const client = await clientForUploadToken(c.req.param('token'));
    if (!client) return c.json({ success: false, code: 'LINK_INVALID', error: 'This upload link is not valid or has been switched off.' }, 404);

    const body = await c.req.json();
    const period = String(body.period || '');
    const category = String(body.category || '');
    const fileName = String(body.fileName || '').trim();
    const sizeBytes = Number(body.sizeBytes || 0);
    const sha256 = typeof body.sha256 === 'string' && /^[a-f0-9]{64}$/.test(body.sha256) ? body.sha256 : null;

    if (!clientMayUsePeriod(period)) return c.json({ success: false, error: 'Choose a month from the last year.' }, 400);
    if (!UPLOAD_CATEGORIES.includes(category)) return c.json({ success: false, error: 'Choose what kind of document this is.' }, 400);
    if (!fileName) return c.json({ success: false, error: 'The file has no name.' }, 400);
    if (!UPLOAD_EXTENSIONS.includes(fileExtension(fileName))) {
      return c.json({ success: false, error: `${fileName}: this file type is not accepted. Send PDF, photos, Excel, Word, CSV or ZIP files.` }, 400);
    }
    if (!(sizeBytes > 0) || sizeBytes > UPLOAD_MAX_BYTES) {
      return c.json({ success: false, error: `${fileName}: files must be under 25 MB.` }, 400);
    }

    if (sha256 && !body.force) {
      const { data: same } = await supabase.from('client_uploads')
        .select('file_name, period, uploaded_at').eq('client_id', client.id).eq('sha256', sha256)
        .order('uploaded_at', { ascending: true }).limit(1);
      if (same?.length) {
        return c.json({
          success: false,
          code: 'DUPLICATE',
          error: `${fileName} was already sent on ${new Date(same[0].uploaded_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' })} (for ${periodLabel(same[0].period)}).`,
        }, 409);
      }
    }

    const suffix = newUploadToken().slice(0, 6);
    const path = `${storageSafe(client.id)}/${period}/${category}/${Date.now()}-${suffix}-${storageSafe(fileName)}`;
    const { data, error } = await supabase.storage.from(UPLOAD_BUCKET).createSignedUploadUrl(path);
    if (error || !data) throw error || new Error('No signed upload URL');

    return c.json({ success: true, data: { path: data.path || path, token: data.token } });
  } catch (error) {
    console.log('Error starting client upload:', error);
    return c.json({ success: false, error: 'Could not start the upload. Please try again.' }, 500);
  }
});

// Step 2: the file has reached storage; record it and tell the office.
app.post('/make-server-0abfa7cf/client-upload/:token/finish', async (c) => {
  try {
    const client = await clientForUploadToken(c.req.param('token'));
    if (!client) return c.json({ success: false, code: 'LINK_INVALID', error: 'This upload link is not valid or has been switched off.' }, 404);

    const body = await c.req.json();
    const period = String(body.period || '');
    const category = String(body.category || '');
    const path = String(body.path || '');
    const fileName = String(body.fileName || '').trim().slice(0, 255);
    const sha256 = typeof body.sha256 === 'string' && /^[a-f0-9]{64}$/.test(body.sha256) ? body.sha256 : null;

    // The path must be one /start could have issued to this client.
    if (!clientMayUsePeriod(period) || !UPLOAD_CATEGORIES.includes(category)
      || !path.startsWith(`${storageSafe(client.id)}/${period}/${category}/`) || path.includes('..')) {
      return c.json({ success: false, error: 'Invalid upload.' }, 400);
    }

    const { error: missing } = await supabase.storage.from(UPLOAD_BUCKET).createSignedUrl(path, 60);
    if (missing) return c.json({ success: false, error: `${fileName} did not finish uploading. Please try again.` }, 400);

    const [{ data: state }, { data: earlier }] = await Promise.all([
      supabase.from('client_upload_periods').select('status')
        .eq('client_id', client.id).eq('period', period).maybeSingle(),
      sha256
        ? supabase.from('client_uploads').select('id').eq('client_id', client.id).eq('sha256', sha256)
          .order('uploaded_at', { ascending: true }).limit(1)
        : Promise.resolve({ data: [] as any[] }),
    ]);

    const { data, error } = await supabase.from('client_uploads').insert({
      client_id: client.id,
      period,
      category,
      file_name: fileName || 'file',
      storage_path: path,
      size_bytes: Math.max(0, Math.round(Number(body.sizeBytes) || 0)),
      mime_type: String(body.mimeType || '').slice(0, 120),
      sha256,
      client_note: String(body.note || '').trim().slice(0, 1000),
      is_late: Boolean(state && state.status !== 'open'),
      duplicate_of: earlier?.[0]?.id ?? null,
    }).select('file_name, category, size_bytes, uploaded_at').single();
    // A retried finish for the same file: already recorded, nothing to do.
    if (error?.code === '23505') return c.json({ success: true });
    if (error) throw error;

    await supabase.from('client_upload_links').update({ last_used_at: new Date().toISOString() }).eq('client_id', client.id);
    await notifyNewUploads(client);
    await broadcastChange('client-uploads');
    return c.json({ success: true, data: uploadRowForClient(data) }, 201);
  } catch (error) {
    console.log('Error finishing client upload:', error);
    return c.json({ success: false, error: 'Could not save the upload. Please try again.' }, 500);
  }
});

// "I've sent everything for this month."
app.post('/make-server-0abfa7cf/client-upload/:token/confirm', async (c) => {
  try {
    const client = await clientForUploadToken(c.req.param('token'));
    if (!client) return c.json({ success: false, code: 'LINK_INVALID', error: 'This upload link is not valid or has been switched off.' }, 404);

    const body = await c.req.json();
    const period = String(body.period || '');
    if (!clientMayUsePeriod(period)) return c.json({ success: false, error: 'Choose a month from the last year.' }, 400);

    const { data: state } = await supabase.from('client_upload_periods').select('status')
      .eq('client_id', client.id).eq('period', period).maybeSingle();
    if (state?.status === 'closed') return c.json({ success: true, data: { periodStatus: 'closed' } });

    const now = new Date().toISOString();
    const { error } = await supabase.from('client_upload_periods').upsert({
      client_id: client.id, period, status: 'client_confirmed', confirmed_at: now, updated_at: now,
    }, { onConflict: 'client_id,period' });
    if (error) throw error;

    if (state?.status !== 'client_confirmed') {
      for (const userId of await uploadRecipients(client.name)) {
        await notifyUser(userId, 'client-upload',
          `${client.name} has sent everything for ${periodLabel(period)}`,
          `The client confirmed that all documents for ${periodLabel(period)} are uploaded.`);
      }
    }
    await broadcastChange('client-uploads');
    return c.json({ success: true, data: { periodStatus: 'client_confirmed' } });
  } catch (error) {
    console.log('Error confirming client upload period:', error);
    return c.json({ success: false, error: 'Could not save. Please try again.' }, 500);
  }
});

// ---- Staff ------------------------------------------------------------------

function uploadRowForStaff(row: any) {
  return {
    id: String(row.id),
    clientId: row.client_id,
    period: row.period,
    category: row.category,
    fileName: row.file_name,
    sizeBytes: row.size_bytes,
    mimeType: row.mime_type,
    clientNote: row.client_note || '',
    status: row.status,
    staffNote: row.staff_note || '',
    taskId: row.task_id || null,
    isLate: Boolean(row.is_late),
    duplicateOf: row.duplicate_of == null ? null : String(row.duplicate_of),
    uploadedAt: row.uploaded_at,
    statusChangedByName: row.status_changed_by_name || '',
    statusChangedAt: row.status_changed_at || null,
  };
}

function periodRowForStaff(row: any) {
  return {
    clientId: row.client_id,
    period: row.period,
    status: row.status,
    confirmedAt: row.confirmed_at || null,
    closedAt: row.closed_at || null,
    closedByName: row.closed_by_name || '',
  };
}

const UPLOAD_COLUMNS = 'id, client_id, period, category, file_name, size_bytes, mime_type, client_note, status, staff_note, task_id, is_late, duplicate_of, uploaded_at, status_changed_by_name, status_changed_at';

// The inbox for one month: every upload, every month status, and the clients
// with a live link who have sent nothing yet.
app.get('/make-server-0abfa7cf/client-uploads', async (c) => {
  try {
    const actor = await uploadStaff(c);
    if (!actor) return c.json({ success: false, error: 'You do not have access to Client Uploads' }, 403);
    const period = String(c.req.query('period') || indiaMonth(0));
    if (!UPLOAD_PERIOD_RE.test(period)) return c.json({ success: false, error: 'Invalid month' }, 400);

    const scope = await uploadClientScope(actor);
    const [uploads, periods, links, pending] = await Promise.all([
      selectAll<any>(() => supabase.from('client_uploads').select(UPLOAD_COLUMNS)
        .eq('period', period).order('uploaded_at', { ascending: false }).order('id', { ascending: false })),
      selectAll<any>(() => supabase.from('client_upload_periods').select('*').eq('period', period)
        .order('client_id')),
      selectAll<any>(() => supabase.from('client_upload_links').select('client_id').eq('active', true)
        .order('client_id')),
      selectAll<any>(() => supabase.from('client_uploads').select('id, client_id, period')
        .eq('status', 'New').neq('period', period).order('id')),
    ]);

    const visibleUploads = uploads.filter(u => inScope(scope, u.client_id));
    const visiblePeriods = periods.filter(p => inScope(scope, p.client_id));
    const linkedIds = links.map(l => l.client_id).filter(id => inScope(scope, id));
    const clientIds = [...new Set([...visibleUploads.map(u => u.client_id), ...visiblePeriods.map(p => p.client_id), ...linkedIds])];
    const clients = await selectIn<any>('clients', 'id, name', 'id', clientIds);

    const newByPeriod: Record<string, number> = {};
    pending.filter(u => inScope(scope, u.client_id))
      .forEach(u => { newByPeriod[u.period] = (newByPeriod[u.period] || 0) + 1; });

    return c.json({
      success: true,
      data: {
        period,
        uploads: visibleUploads.map(uploadRowForStaff),
        periods: visiblePeriods.map(periodRowForStaff),
        clients: clients.map(cl => ({ id: cl.id, name: cl.name, hasLink: linkedIds.includes(cl.id) })),
        newByPeriod,
      },
    });
  } catch (error) {
    console.log('Error fetching client uploads:', error);
    return c.json({ success: false, error: 'Failed to load client uploads' }, 500);
  }
});

// Everything a client has sent, for the task details screen. Tasks name their
// client in text, so the client is found by name.
app.get('/make-server-0abfa7cf/client-uploads/for-client', async (c) => {
  try {
    const actor = await uploadStaff(c);
    if (!actor) return c.json({ success: false, error: 'You do not have access to Client Uploads' }, 403);
    const name = String(c.req.query('name') || '').trim();
    if (!name) return c.json({ success: true, data: { clientIds: [], uploads: [], periods: [] } });

    const scope = await uploadClientScope(actor);
    const { data: matches, error } = await supabase.from('clients').select('id').ilike('name', ilikeExact(name));
    if (error) throw error;
    const ids = (matches || []).map((m: any) => m.id).filter((id: string) => inScope(scope, id));
    if (!ids.length) return c.json({ success: true, data: { clientIds: [], uploads: [], periods: [] } });

    const [{ data: uploads, error: uploadsError }, { data: periods, error: periodsError }] = await Promise.all([
      supabase.from('client_uploads').select(UPLOAD_COLUMNS).in('client_id', ids)
        .order('uploaded_at', { ascending: false }).limit(500),
      supabase.from('client_upload_periods').select('*').in('client_id', ids),
    ]);
    if (uploadsError) throw uploadsError;
    if (periodsError) throw periodsError;

    return c.json({
      success: true,
      data: {
        clientIds: ids,
        uploads: (uploads || []).map(uploadRowForStaff),
        periods: (periods || []).map(periodRowForStaff),
      },
    });
  } catch (error) {
    console.log('Error fetching client uploads for client:', error);
    return c.json({ success: false, error: 'Failed to load client uploads' }, 500);
  }
});

// A ten-minute link to open or download one file.
app.get('/make-server-0abfa7cf/client-uploads/:id/file', async (c) => {
  try {
    const actor = await uploadStaff(c);
    if (!actor) return c.json({ success: false, error: 'You do not have access to Client Uploads' }, 403);
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id)) return c.json({ success: false, error: 'File not found' }, 404);

    const { data: row } = await supabase.from('client_uploads')
      .select('client_id, storage_path, file_name').eq('id', id).maybeSingle();
    if (!row || !inScope(await uploadClientScope(actor), row.client_id)) {
      return c.json({ success: false, error: 'File not found' }, 404);
    }

    const download = c.req.query('download') === '1';
    const { data, error } = await supabase.storage.from(UPLOAD_BUCKET)
      .createSignedUrl(row.storage_path, 600, download ? { download: row.file_name } : undefined);
    if (error || !data) throw error || new Error('No signed URL');
    return c.json({ success: true, data: { url: data.signedUrl } });
  } catch (error) {
    console.log('Error opening client upload:', error);
    return c.json({ success: false, error: 'Could not open the file' }, 500);
  }
});

// Mark a file processed / query raised, note on it, or pin it to a task.
app.put('/make-server-0abfa7cf/client-uploads/:id', async (c) => {
  try {
    const actor = await uploadStaff(c);
    if (!actor) return c.json({ success: false, error: 'You do not have access to Client Uploads' }, 403);
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id)) return c.json({ success: false, error: 'File not found' }, 404);

    const { data: row } = await supabase.from('client_uploads').select('id, client_id, status').eq('id', id).maybeSingle();
    if (!row || !inScope(await uploadClientScope(actor), row.client_id)) {
      return c.json({ success: false, error: 'File not found' }, 404);
    }

    const body = await c.req.json();
    const update: Record<string, any> = {};
    if (body.status !== undefined) {
      if (!UPLOAD_STATUSES.includes(body.status)) return c.json({ success: false, error: 'Invalid status' }, 400);
      if (body.status !== row.status) {
        update.status = body.status;
        update.status_changed_by_id = actor.id;
        update.status_changed_by_name = actor.name;
        update.status_changed_at = new Date().toISOString();
      }
    }
    if (body.staffNote !== undefined) update.staff_note = String(body.staffNote || '').trim().slice(0, 2000);
    if (body.taskId !== undefined) {
      const taskId = body.taskId ? String(body.taskId) : null;
      if (taskId) {
        const { data: task } = await supabase.from('tasks').select('id').eq('id', taskId).maybeSingle();
        if (!task) return c.json({ success: false, error: 'Task not found' }, 404);
      }
      update.task_id = taskId;
    }
    if (!Object.keys(update).length) return c.json({ success: true });

    const { data, error } = await supabase.from('client_uploads').update(update).eq('id', id)
      .select(UPLOAD_COLUMNS).single();
    if (error) throw error;
    await broadcastChange('client-uploads');
    return c.json({ success: true, data: uploadRowForStaff(data) });
  } catch (error) {
    console.log('Error updating client upload:', error);
    return c.json({ success: false, error: 'Failed to update the file' }, 500);
  }
});

// Close a month (e.g. once the return is filed) or reopen it.
app.put('/make-server-0abfa7cf/client-upload-periods', async (c) => {
  try {
    const actor = await uploadStaff(c);
    if (!actor) return c.json({ success: false, error: 'You do not have access to Client Uploads' }, 403);
    const body = await c.req.json();
    const clientId = String(body.clientId || '');
    const period = String(body.period || '');
    const status = String(body.status || '');
    if (!clientId || !UPLOAD_PERIOD_RE.test(period) || !['open', 'closed'].includes(status)) {
      return c.json({ success: false, error: 'Client, month and status are required' }, 400);
    }
    if (!inScope(await uploadClientScope(actor), clientId)) {
      return c.json({ success: false, error: 'Client not found' }, 404);
    }

    const now = new Date().toISOString();
    const { data, error } = await supabase.from('client_upload_periods').upsert({
      client_id: clientId,
      period,
      status,
      closed_at: status === 'closed' ? now : null,
      closed_by_name: status === 'closed' ? actor.name : null,
      // Reopening clears the client's confirmation too: they are being asked for more.
      ...(status === 'open' ? { confirmed_at: null } : {}),
      updated_at: now,
    }, { onConflict: 'client_id,period' }).select('*').single();
    if (error) throw error;
    await broadcastChange('client-uploads');
    return c.json({ success: true, data: periodRowForStaff(data) });
  } catch (error) {
    console.log('Error updating client upload period:', error);
    return c.json({ success: false, error: 'Failed to update the month' }, 500);
  }
});

// Every client this person can see, with its upload link if it has one.
app.get('/make-server-0abfa7cf/client-upload-links', async (c) => {
  try {
    const actor = await uploadStaff(c);
    if (!actor) return c.json({ success: false, error: 'You do not have access to Client Uploads' }, 403);
    const scope = await uploadClientScope(actor);

    const [clients, links] = await Promise.all([
      scope === null
        ? selectAll<any>(() => supabase.from('clients').select('id, name, firm_name, status').order('name').order('id'))
        : selectIn<any>('clients', 'id, name, firm_name, status', 'id', [...scope]),
      selectAll<any>(() => supabase.from('client_upload_links').select('*').order('client_id')),
    ]);
    const linkBy = new Map(links.map(l => [l.client_id, l]));

    return c.json({
      success: true,
      data: {
        canManage: isPrivileged(actor.role),
        clients: clients.map(cl => {
          const link = linkBy.get(cl.id);
          return {
            id: cl.id,
            name: cl.name,
            firmName: cl.firm_name || '',
            status: cl.status || '',
            link: link ? {
              token: link.token,
              active: Boolean(link.active),
              createdAt: link.created_at,
              createdByName: link.created_by_name || '',
              lastUsedAt: link.last_used_at || null,
            } : null,
          };
        }),
      },
    });
  } catch (error) {
    console.log('Error fetching client upload links:', error);
    return c.json({ success: false, error: 'Failed to load upload links' }, 500);
  }
});

// Create a client's link. Anyone who can see the client may create the first
// one; replacing or switching one off is for partners and admin.
app.post('/make-server-0abfa7cf/client-upload-links', async (c) => {
  try {
    const actor = await uploadStaff(c);
    if (!actor) return c.json({ success: false, error: 'You do not have access to Client Uploads' }, 403);
    const body = await c.req.json();
    const clientId = String(body.clientId || '');
    const regenerate = Boolean(body.regenerate);
    if (!clientId || !inScope(await uploadClientScope(actor), clientId)) {
      return c.json({ success: false, error: 'Client not found' }, 404);
    }
    const { data: client } = await supabase.from('clients').select('id').eq('id', clientId).maybeSingle();
    if (!client) return c.json({ success: false, error: 'Client not found' }, 404);

    const { data: existing } = await supabase.from('client_upload_links').select('*').eq('client_id', clientId).maybeSingle();
    if (existing && !regenerate) return c.json({ success: true, data: { token: existing.token, active: existing.active } });
    if (existing && !isPrivileged(actor.role)) {
      return c.json({ success: false, error: 'Only partners and admin can replace an upload link' }, 403);
    }

    const now = new Date().toISOString();
    const token = newUploadToken();
    const { error } = await supabase.from('client_upload_links').upsert({
      client_id: clientId,
      token,
      active: true,
      created_by_id: actor.id,
      created_by_name: actor.name,
      created_at: now,
      updated_at: now,
      last_used_at: null,
    }, { onConflict: 'client_id' });
    if (error) throw error;
    await broadcastChange('client-uploads');
    return c.json({ success: true, data: { token, active: true } }, 201);
  } catch (error) {
    console.log('Error creating client upload link:', error);
    return c.json({ success: false, error: 'Failed to create the upload link' }, 500);
  }
});

// Switch a link off (or back on). Partners and admin only.
app.put('/make-server-0abfa7cf/client-upload-links/:clientId', async (c) => {
  try {
    const actor = await uploadStaff(c);
    if (!actor || !isPrivileged(actor.role)) {
      return c.json({ success: false, error: 'Only partners and admin can switch upload links on or off' }, 403);
    }
    const body = await c.req.json();
    const { data, error } = await supabase.from('client_upload_links')
      .update({ active: Boolean(body.active), updated_at: new Date().toISOString() })
      .eq('client_id', c.req.param('clientId')).select('client_id');
    if (error) throw error;
    if (!data?.length) return c.json({ success: false, error: 'Link not found' }, 404);
    await broadcastChange('client-uploads');
    return c.json({ success: true });
  } catch (error) {
    console.log('Error updating client upload link:', error);
    return c.json({ success: false, error: 'Failed to update the upload link' }, 500);
  }
});

Deno.serve(app.fetch);
