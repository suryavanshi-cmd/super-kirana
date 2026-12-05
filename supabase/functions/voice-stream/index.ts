// voice-stream — live speech-to-text for the hold-to-talk mic.
//
// Same approach as the ChatGPT / Google / Sarvam mics: the phone records from the first touch and
// streams small 100 ms chunks while the button is held; text comes back live, and the final text
// arrives a moment after release. This function is only a relay with the shop's checks in front:
//
//   phone ──WebSocket (16 kHz mono PCM, binary)──▶ voice-stream ──WebSocket──▶ Sarvam saaras:v4 realtime
//                                                   │ checks: signed-in member of the shop,
//                                                   │ rate limit, demo-shop allowance
//   phone ◀── {t:'partial'|'final'|'error'} ────────┘
//
// - Push-to-talk ("manual" endpointing): speech_start on press, speech_end on release, so nothing
//   is cut off and nothing is sent while the button is up. Sarvam bills only the audio it receives.
// - The shop's item names (≤ 50, chosen by the phone) are sent as keyterms so they are spelt right.
// - Audio is never stored or logged. The Sarvam key stays here (env or Vault), never in the browser.
// - Browsers cannot set headers on a WebSocket, so the user's token comes as ?jwt= (deploy with
//   --no-verify-jwt; the token is checked here with the user's own rights).
//
// Phone → here (text):   {t:'hello', lang, terms[]} · {t:'start'} · {t:'end'} · {t:'cancel'} · {t:'ping'}
// Phone → here (binary): 16-bit little-endian PCM, 16 kHz mono, ≤ 0.5 s per message
// Here → phone:          {t:'ready'} · {t:'partial', text} · {t:'final', text, ms} · {t:'error', code, detail}
//
// GET with ?probe=1 (normal HTTP, Authorization header) answers {configured} so the app can choose
// this mic or fall back to the phone's own / the Gemini backup.
import { createClient } from 'npm:@supabase/supabase-js@2';

const URL_ = Deno.env.get('SUPABASE_URL')!;
const ANON = Deno.env.get('SUPABASE_ANON_KEY') ?? Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? '';
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? Deno.env.get('SUPABASE_SECRET_KEY') ?? '';
const ENV_KEY = Deno.env.get('SARVAM_API_KEY') ?? '';
const SARVAM_WS = Deno.env.get('SARVAM_WS_URL') ?? 'wss://api.sarvam.ai/speech-to-text-realtime/ws';
const LANGS = new Set(['mr-IN', 'hi-IN', 'en-IN']);
const MAX_LIFE_MS = 140_000;        // edge functions end at 150 s on the free plan: close first, the phone reopens
const MAX_UTTER_MS = 20_000;        // one press is a short list of items
const MAX_FRAME = 16_000;           // 0.5 s of 16 kHz 16-bit audio (Sarvam's limit per chunk in fast mode)
const PROMPT = 'Kirana shop billing in Maharashtra: item names, quantities (किलो, ग्रॅम, लिटर, नग, पाकीट) and prices in rupees. Write numbers as digits.';

const cors = {
  'Access-Control-Allow-Origin': Deno.env.get('APP_ORIGIN') ?? '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

type Svc = { rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> };
let cachedKey = '';
async function sarvamKey(svc: Svc): Promise<string> {
  if (ENV_KEY) return ENV_KEY;
  if (!cachedKey) { const { data } = await svc.rpc('svc_sarvam_key'); cachedKey = typeof data === 'string' ? data : ''; }
  return cachedKey;
}

/** Signed-in user and their membership of the shop, checked with the user's own token. */
async function member(token: string, shopId: string): Promise<{ userId: string } | { error: string; status: number }> {
  if (!token) return { error: 'NOT_AUTHENTICATED', status: 401 };
  const user = createClient(URL_, ANON, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } });
  const { data: ctx, error } = await user.rpc('my_context');
  if (error || !ctx) return { error: 'NOT_AUTHENTICATED', status: 401 };
  if (!(ctx.shops as { id: string }[]).some((s) => s.id === shopId)) return { error: 'FORBIDDEN', status: 403 };
  return { userId: String(ctx.user_id) };
}

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Item names from the phone: plain text only, ≤ 50 terms of ≤ 64 characters (Sarvam's limits). */
function cleanTerms(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out = new Set<string>();
  for (const x of v) {
    if (typeof x !== 'string') continue;
    const s = x.replace(/[<>"\\\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (s.length >= 2 && s.length <= 64) out.add(s);
    if (out.size >= 50) break;
  }
  return [...out];
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const url = new URL(req.url);
  const shopId = url.searchParams.get('shop_id') ?? '';
  const upgrade = (req.headers.get('upgrade') ?? '').toLowerCase() === 'websocket';
  const svc = createClient(URL_, SERVICE, { auth: { persistSession: false } });

  if (!upgrade) {
    // Probe: is the live mic set up for this user and shop? Also wakes this function up.
    const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const who = await member(token, shopId);
    if ('error' in who) return json(who.status, { error: who.error });
    const key = await sarvamKey(svc).catch(() => '');
    return json(200, { configured: !!key });
  }

  const who = await member(url.searchParams.get('jwt') ?? '', shopId);
  if ('error' in who) return json(who.status, { error: who.error });
  const key = await sarvamKey(svc).catch(() => '');
  if (!key) return json(503, { error: 'NOT_CONFIGURED', detail: 'Sarvam key missing: SARVAM_API_KEY secret or Vault sarvam_api_key' });
  const { data: allowed } = await svc.rpc('svc_rate_limit', { p_key: `sttws:${who.userId}`, p_max: 200, p_window_seconds: 3600 });
  if (allowed === false) return json(429, { error: 'TOO_MANY_ATTEMPTS' });

  const { socket: phone, response } = Deno.upgradeWebSocket(req);
  phone.binaryType = 'arraybuffer';
  const opened = Date.now();
  let upstream: WebSocket | null = null;
  let upReady: Promise<void> | null = null;
  let chain: Promise<void> = Promise.resolve();
  let inUtterance = false, dropping = false, closing = false;
  let utterStarted = 0;
  // One record per speech_start actually sent to Sarvam, in order; its final pops the oldest.
  interface Utter { drop: boolean; endedAt: number }
  const sent: Utter[] = [];
  let current: Utter | null = null;
  let lifeTimer: ReturnType<typeof setTimeout> | undefined;

  const say = (msg: Record<string, unknown>) => { try { if (phone.readyState === WebSocket.OPEN) phone.send(JSON.stringify(msg)); } catch { /* phone gone */ } };
  const fail = (code: string, detail = '', fatal = false) => {
    say({ t: 'error', code, detail: detail.replace(/[A-Za-z0-9_-]{24,}/g, '[…]').slice(0, 240) });
    if (fatal) shutdown();
  };
  function shutdown() {
    if (closing) return;
    closing = true;
    clearTimeout(lifeTimer);
    try { upstream?.send(JSON.stringify({ event: 'end' })); } catch { /* not open */ }
    try { upstream?.close(); } catch { /* ignore */ }
    try { phone.close(1000, 'done'); } catch { /* ignore */ }
  }
  // Every action runs in order, after Sarvam's socket is open.
  const later = (fn: () => void | Promise<void>) => { chain = chain.then(async () => { if (upReady) await upReady; if (!closing) await fn(); }).catch(() => undefined); };
  const toSarvam = (msg: Record<string, unknown>) => { if (upstream?.readyState === WebSocket.OPEN) upstream.send(JSON.stringify(msg)); };

  function connect(lang: string, terms: string[]) {
    const q = new URLSearchParams({
      language_code: lang, model: 'saaras:v4', stream_type: 'fast', mode: 'transcribe',
      endpointing: 'manual', encoding: 'linear16', sample_rate: '16000', prompt: PROMPT,
    });
    if (terms.length) q.set('keyterms', JSON.stringify(terms));
    const up = new WebSocket(`${SARVAM_WS}?${q}`, [`api-subscription-key.${key}`]);
    upstream = up;
    upReady = new Promise<void>((ok, bad) => {
      up.onopen = () => { say({ t: 'ready' }); ok(); };
      up.onerror = () => bad(new Error('sarvam socket error'));
      setTimeout(() => bad(new Error('sarvam connect timeout')), 8000);
    });
    upReady.catch((e) => fail('STT_CONNECT', e instanceof Error ? e.message : '', true));
    up.onmessage = (ev) => {
      let m: { event?: string; text?: string; code?: string; message?: string; is_fatal?: boolean; status_code?: number };
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.event === 'transcript.partial') { if (inUtterance && current && !current.drop) say({ t: 'partial', text: String(m.text ?? '').slice(0, 400) }); }
      else if (m.event === 'transcript.final') {
        const u = sent.shift();
        if (u && !u.drop) say({ t: 'final', text: String(m.text ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 400), ms: u.endedAt ? Date.now() - u.endedAt : null });
        if (!sent.length && !inUtterance && Date.now() - opened > MAX_LIFE_MS - 15_000) shutdown();       // recycle while idle
      } else if (m.event === 'error') {
        const code = m.code === 'invalid_subscription_key' ? 'STT_AUTH' : m.status_code === 429 || /quota|limit/i.test(m.message ?? '') ? 'AI_BUSY' : 'STT_ERROR';
        fail(code, `${m.code ?? ''}: ${m.message ?? ''}`, m.is_fatal !== false);
      }
    };
    up.onclose = (ev) => { if (!closing) { fail(ev.code === 1003 ? 'AI_BUSY' : 'STT_CLOSED', `sarvam closed ${ev.code} ${ev.reason}`); shutdown(); } };
  }

  phone.onopen = () => {
    lifeTimer = setTimeout(() => { if (inUtterance) { say({ t: 'recycle' }); } shutdown(); }, MAX_LIFE_MS);
  };
  phone.onmessage = (ev) => {
    if (closing) return;
    if (ev.data instanceof ArrayBuffer) {
      if (!inUtterance || dropping || !current) return;
      const u = current;
      const bytes = new Uint8Array(ev.data);
      if (bytes.length === 0 || bytes.length > MAX_FRAME || bytes.length % 2) { fail('BAD_AUDIO', `frame ${bytes.length} bytes`); return; }
      if (Date.now() - utterStarted > MAX_UTTER_MS) return;          // too long: the rest is ignored
      later(() => { if (sent.includes(u) && !u.drop) toSarvam({ event: 'audio_input', audio: b64(bytes) }); });
      return;
    }
    let m: { t?: string; lang?: string; terms?: unknown };
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.t === 'hello' && !upstream) {
      connect(LANGS.has(m.lang ?? '') ? m.lang! : 'mr-IN', cleanTerms(m.terms));
    } else if (m.t === 'start' && upstream && !inUtterance) {
      inUtterance = true; dropping = false; utterStarted = Date.now();
      const u: Utter = { drop: false, endedAt: 0 };
      current = u;
      later(async () => {
        // Per spoken command: the same allowance as the other speech backup, and the demo shop's day limit.
        const [{ data: ok }, { data: demoOk }] = await Promise.all([
          svc.rpc('svc_rate_limit', { p_key: `stt:${who.userId}`, p_max: 600, p_window_seconds: 3600 }),
          svc.rpc('svc_demo_charge', { p_shop_id: shopId }),
        ]);
        if (ok === false || demoOk === false) { if (current === u) dropping = true; fail(demoOk === false ? 'DEMO_LIMIT' : 'TOO_MANY_ATTEMPTS'); return; }
        if (u.drop) return;                                   // cancelled before it began
        sent.push(u);
        toSarvam({ event: 'speech_start' });
      });
    } else if ((m.t === 'end' || m.t === 'cancel') && inUtterance && current) {
      const u = current;
      inUtterance = false; current = null;
      if (m.t === 'cancel') u.drop = true;
      u.endedAt = Date.now();
      later(() => { if (sent.includes(u)) toSarvam({ event: 'speech_end' }); });
    } else if (m.t === 'ping') {
      later(() => toSarvam({ event: 'ping' }));
    }
  };
  phone.onclose = () => shutdown();
  phone.onerror = () => shutdown();
  return response;
});
