// WhatsApp webhook: where Meta sends delivery reports and client replies.
//
// Meta calls this without a Supabase login, so it is deployed with
// verify_jwt = false (supabase/config.toml). It does two things only:
//   GET  - answers Meta's one-time check when the webhook is registered
//          (hub.verify_token must equal WHATSAPP_VERIFY_TOKEN).
//   POST - checks Meta's signature (X-Hub-Signature-256, HMAC of the body with
//          WHATSAPP_APP_SECRET), then passes the body on to the main function's
//          /whatsapp/webhook-events with WHATSAPP_SHARED_SECRET.
// Everything else (updating messages, STOP, notifying staff) happens there.
// See docs/whatsapp.md.

const VERIFY_TOKEN = Deno.env.get('WHATSAPP_VERIFY_TOKEN') ?? '';
const APP_SECRET = Deno.env.get('WHATSAPP_APP_SECRET') ?? '';
const SHARED_SECRET = Deno.env.get('WHATSAPP_SHARED_SECRET') ?? '';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';

const encoder = new TextEncoder();

async function signatureOk(body: string, header: string | null): Promise<boolean> {
  if (!APP_SECRET || !header?.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', encoder.encode(APP_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)));
  const expected = 'sha256=' + Array.from(mac, b => b.toString(16).padStart(2, '0')).join('');
  if (expected.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);

  if (req.method === 'GET') {
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge') ?? '';
    if (mode === 'subscribe' && VERIFY_TOKEN && token === VERIFY_TOKEN) {
      return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
    return new Response('Forbidden', { status: 403 });
  }

  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const body = await req.text();
  if (!(await signatureOk(body, req.headers.get('x-hub-signature-256')))) {
    console.log('WhatsApp webhook: bad or missing signature');
    return new Response('Bad signature', { status: 401 });
  }

  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/make-server-0abfa7cf/whatsapp/webhook-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ANON_KEY}`,
        apikey: ANON_KEY,
        'x-whatsapp-secret': SHARED_SECRET,
      },
      body,
    });
    // A failure makes Meta retry later, which is what we want.
    if (!res.ok) {
      console.log('WhatsApp webhook: main function answered', res.status, await res.text());
      return new Response('Not processed', { status: 500 });
    }
    return new Response('OK', { status: 200 });
  } catch (e) {
    console.log('WhatsApp webhook: could not reach main function', e);
    return new Response('Not processed', { status: 500 });
  }
});
