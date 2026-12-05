'use client';
// Live mic — hold to talk, text while you speak. The same tricks the ChatGPT / Google / Sarvam mics use:
//
//  1. Nothing is lost at the start: the microphone is kept open for a minute after use and the last
//     0.4 s is always kept, so the first word is in even if you start talking as you press.
//  2. The connection is opened before you press (when the mic panel opens), and while it is still
//     opening the audio waits on the phone — it is never thrown away.
//  3. Audio goes out in 100 ms pieces while the button is held (16 kHz mono, what speech models use),
//     so Sarvam has heard almost everything by the time you let go: the final text comes ~0.3–0.7 s later.
//  4. Light noise handling only (the phone's own noise suppression and echo cancellation); Sarvam's
//     model is trained on noisy Indian audio and gets the shop's item names as keyterms.
//  5. If the live connection fails at any point, the recorded audio is sent once to the existing
//     speech-to-text backup instead — the shopkeeper never has to say it again.
//
// Server side: supabase/functions/voice-stream (relay to Sarvam saaras:v4 realtime, push-to-talk).
import { supabase, SUPABASE_KEY, SUPABASE_URL } from '../supabase';
import { transcribe } from './cloud';

const RATE = 16_000;
const FRAME = 1_600;              // 100 ms per message
const PREROLL = 6_400;            // 400 ms kept from before the press
const MIC_IDLE_MS = 60_000;       // microphone released after a minute without use
const LINK_IDLE_MS = 90_000;      // connection closed after 1.5 minutes without use
const FINAL_WAIT_MS = 4_500;      // after release: wait this long for the live text, then use the backup
const MAX_MS = 20_000;

export type LiveError = 'denied' | 'unavailable' | 'nospeech' | 'demo' | 'quota' | 'error';
export class LiveFailure extends Error { constructor(public kind: LiveError, public cause_: string) { super(kind); } }
export interface LiveResult { text: string; via: 'live' | 'backup'; ms: number }
export interface LiveStart {
  shopId: string; lang: string; terms: string[];
  onPartial?: (text: string) => void; onLevel?: (v: number) => void;
  /** Called when the recording should end by itself: the 20 s limit, or (tap mode) ~1 s of quiet after speech. */
  onAutoStop: () => void;
  /** Tap mode stops on quiet; hold mode stops on release. */
  tapMode: boolean;
}

// ---------------------------------------------------------------- availability (asked once per shop)
let probe: { shop: string; ok: Promise<boolean> } | null = null;
export function liveAvailable(shopId: string): Promise<boolean> {
  if (typeof window === 'undefined' || !('WebSocket' in window) || !SUPABASE_URL) return Promise.resolve(false);
  if (probe?.shop !== shopId) {
    const ok = (async () => {
      const { data } = await supabase().auth.getSession();
      const r = await fetch(`${SUPABASE_URL}/functions/v1/voice-stream?probe=1&shop_id=${encodeURIComponent(shopId)}`, {
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${data.session?.access_token ?? ''}` }, signal: AbortSignal.timeout(8000),
      });
      return r.ok && ((await r.json()) as { configured?: boolean }).configured === true;
    })().catch(() => false);
    probe = { shop: shopId, ok };
  }
  return probe.ok;
}
/** After a live failure that is not the user's fault, the app uses the other recognisers until reload. */
export function liveBroken(shopId: string) { probe = { shop: shopId, ok: Promise.resolve(false) }; }

// ---------------------------------------------------------------- connection to voice-stream
type ServerMsg = { t: 'ready' } | { t: 'partial'; text: string } | { t: 'final'; text: string; ms: number | null }
  | { t: 'error'; code: string; detail?: string } | { t: 'recycle' };
interface Link { ws: WebSocket; key: string; queue: (string | ArrayBuffer)[]; ready: boolean; idle: ReturnType<typeof setTimeout> | null; ping: ReturnType<typeof setInterval> | null; dead: boolean }
let link: Link | null = null;
let listener: ((m: ServerMsg | { t: 'closed' }) => void) | null = null;

function linkKey(o: { shopId: string; lang: string; terms: string[] }) { return `${o.shopId}|${o.lang}|${o.terms.join(',')}`; }

async function openLink(o: { shopId: string; lang: string; terms: string[] }): Promise<Link> {
  const key = linkKey(o);
  if (link && !link.dead && link.key === key) { touchLink(link); return link; }
  closeLink();
  const { data } = await supabase().auth.getSession();
  const token = data.session?.access_token ?? '';
  const url = `${SUPABASE_URL.replace(/^http/, 'ws')}/functions/v1/voice-stream?shop_id=${encodeURIComponent(o.shopId)}&jwt=${encodeURIComponent(token)}`;
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  const l: Link = { ws, key, queue: [], ready: false, idle: null, ping: null, dead: false };
  link = l;
  ws.onopen = () => {
    ws.send(JSON.stringify({ t: 'hello', lang: o.lang, terms: o.terms }));
    for (const m of l.queue) ws.send(m);
    l.queue = [];
    l.ping = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('{"t":"ping"}'); }, 25_000);
  };
  ws.onmessage = (ev) => {
    let m: ServerMsg;
    try { m = JSON.parse(String(ev.data)) as ServerMsg; } catch { return; }
    if (m.t === 'ready') l.ready = true;
    listener?.(m);
  };
  ws.onclose = () => { const current = link === l; dropLink(l); if (current) listener?.({ t: 'closed' }); };   // an old link closing is not news
  ws.onerror = () => { /* onclose follows */ };
  touchLink(l);
  return l;
}
function touchLink(l: Link) {
  if (l.idle) clearTimeout(l.idle);
  l.idle = setTimeout(() => { if (!recording) closeLink(); }, LINK_IDLE_MS);
}
function dropLink(l: Link) {
  l.dead = true;
  if (l.idle) clearTimeout(l.idle);
  if (l.ping) clearInterval(l.ping);
  if (link === l) link = null;
}
function closeLink() { const l = link; if (!l) return; dropLink(l); try { l.ws.close(); } catch { /* ignore */ } }
function send(m: string | ArrayBuffer) {
  const l = link;
  if (!l || l.dead) return;
  if (l.ws.readyState === WebSocket.OPEN) l.ws.send(m);
  else if (l.queue.length < 400) l.queue.push(m);       // ≈ 40 s of audio at most while connecting
}

// ---------------------------------------------------------------- microphone (kept warm between presses)
type AC = typeof AudioContext;
interface Mic { stream: MediaStream; ctx: AudioContext; src: MediaStreamAudioSourceNode; node: ScriptProcessorNode; idle: ReturnType<typeof setTimeout> | null }
let mic: Mic | null = null;
let ring = new Int16Array(0);                 // last 300 ms while not recording
let carry = new Float32Array(0);              // input not yet resampled
let pending: number[] = [];                   // 16 kHz samples not yet sent as a full frame
let taken: Int16Array[] = [];                 // everything recorded this turn (for the backup)
let recording = false;
let levelCb: ((v: number) => void) | null = null;
let vad: { cb: () => void; on: boolean; noise: number; n: number; speech: boolean; quietMs: number; totalMs: number } | null = null;

async function openMic(): Promise<Mic> {
  if (mic && mic.stream.getAudioTracks().some((t) => t.readyState === 'live')) { await mic.ctx.resume().catch(() => undefined); touchMic(mic); return mic; }
  releaseMic();
  const w = window as unknown as { AudioContext?: AC; webkitAudioContext?: AC };
  const Ctx = (w.AudioContext ?? w.webkitAudioContext)!;
  const ctx = new Ctx();                       // created inside the press, so phones let it run
  void ctx.resume();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    void ctx.close();
    const name = e instanceof DOMException ? e.name : '';
    throw new LiveFailure(name === 'NotFoundError' || name === 'OverconstrainedError' ? 'unavailable' : 'denied', `mic: ${name || 'failed'}`);
  }
  const src = ctx.createMediaStreamSource(stream);
  const node = ctx.createScriptProcessor(2048, 1, 1);
  const rate = ctx.sampleRate;
  node.onaudioprocess = (e) => onAudio(e.inputBuffer.getChannelData(0), rate);
  src.connect(node);
  node.connect(ctx.destination);               // needed for the processor to run (it outputs silence)
  const m: Mic = { stream, ctx, src, node, idle: null };
  mic = m;
  touchMic(m);
  return m;
}
function touchMic(m: Mic) {
  if (m.idle) clearTimeout(m.idle);
  m.idle = setTimeout(() => { if (!recording) releaseMic(); }, MIC_IDLE_MS);
}
/** Turns the microphone off now (screen hidden, panel closed, or a minute unused). */
export function releaseMic() {
  const m = mic;
  mic = null;
  if (!m) return;
  if (m.idle) clearTimeout(m.idle);
  m.node.onaudioprocess = null;
  try { m.node.disconnect(); m.src.disconnect(); } catch { /* ignore */ }
  m.stream.getTracks().forEach((t) => t.stop());
  void m.ctx.close().catch(() => undefined);
  ring = new Int16Array(0); carry = new Float32Array(0);
}
export function releaseAll() { if (!recording) { releaseMic(); closeLink(); } }

function onAudio(input: Float32Array, rate: number) {
  let sum = 0;
  for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
  const rms = Math.sqrt(sum / Math.max(1, input.length));
  if (recording) levelCb?.(Math.min(1, rms * 12));
  // Resample to 16 kHz (averaging; enough for speech) and convert to 16-bit.
  const all = new Float32Array(carry.length + input.length);
  all.set(carry); all.set(input, carry.length);
  const ratio = rate / RATE;
  const n = Math.floor(all.length / ratio);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio), b = Math.min(all.length, Math.floor((i + 1) * ratio));
    let s = 0;
    for (let k = a; k < b; k++) s += all[k];
    const x = Math.max(-1, Math.min(1, s / Math.max(1, b - a)));
    out[i] = x < 0 ? x * 0x8000 : x * 0x7fff;
  }
  carry = all.slice(Math.floor(n * ratio));
  if (!recording) {
    const r = new Int16Array(Math.min(PREROLL, ring.length + out.length));
    const joined = new Int16Array(ring.length + out.length); joined.set(ring); joined.set(out, ring.length);
    r.set(joined.subarray(joined.length - r.length));
    ring = r;
    return;
  }
  push(out);
  if (vad) {
    const ms = (input.length / rate) * 1000;
    vad.totalMs += ms;
    if (vad.n < 3) { vad.noise = (vad.noise * vad.n + rms) / (vad.n + 1); vad.n++; }
    const voice = rms > Math.max(0.012, vad.noise * 3);
    if (voice) { vad.speech = true; vad.quietMs = 0; } else if (vad.speech) vad.quietMs += ms;
    if (vad.on && ((vad.speech && vad.quietMs >= 1000) || (!vad.speech && vad.totalMs >= 6000))) { const cb = vad.cb; vad = null; cb(); }
  }
}
function push(samples: Int16Array) {
  taken.push(samples);
  for (let i = 0; i < samples.length; i++) pending.push(samples[i]);
  while (pending.length >= FRAME) {
    const f = Int16Array.from(pending.splice(0, FRAME));
    send(f.buffer);
  }
}
function flushPending() {
  if (pending.length) { const f = Int16Array.from(pending); pending = []; send(f.buffer); }
}

// ---------------------------------------------------------------- one press
let turn: { started: number; final: Promise<string>; settle: (r: { text?: string; error?: string }) => void } | null = null;
let maxTimer: ReturnType<typeof setTimeout> | null = null;

/** Opens the connection in advance (call when a mic panel opens). The microphone is opened on the press. */
export function prepareLive(o: { shopId: string; lang: string; terms: string[] }) { void openLink(o).catch(() => undefined); }

/** Starts recording at once. Call it from the press (pointerdown) — phones only allow audio inside a tap. */
export async function startLive(o: LiveStart): Promise<void> {
  if (recording) return;
  const linkP = openLink(o).catch(() => null);
  await openMic();
  await linkP;
  recording = true;
  pending = []; taken = [];
  levelCb = o.onLevel ?? null;
  vad = { cb: o.onAutoStop, on: o.tapMode, noise: 0, n: 0, speech: false, quietMs: 0, totalMs: 0 };
  let settle: (r: { text?: string; error?: string }) => void = () => undefined;
  const final = new Promise<string>((ok, bad) => {
    settle = (r) => { listener = null; if (r.error !== undefined) bad(new Error(r.error)); else ok(r.text ?? ''); };
  });
  final.catch(() => undefined);
  turn = { started: Date.now(), final, settle };
  const done = settle;                         // this press only (turn is cleared on release)
  listener = (m) => {
    if (m.t === 'partial') { if (recording) o.onPartial?.(m.text); }
    else if (m.t === 'final') done({ text: m.text });
    else if (m.t === 'error') done({ error: m.code + (m.detail ? ` ${m.detail}` : '') });
    else if (m.t === 'closed' || m.t === 'recycle') done({ error: 'STT_CLOSED connection closed' });
  };
  send(JSON.stringify({ t: 'start' }));
  if (ring.length) push(ring);                 // the moment just before the press
  ring = new Int16Array(0);
  if (maxTimer) clearTimeout(maxTimer);
  maxTimer = setTimeout(() => o.onAutoStop(), MAX_MS);
}

/** Release: returns the final text (live, or the backup recogniser with the same audio). */
export async function stopLive(o: { shopId: string; lang: string }): Promise<LiveResult> {
  const t = turn;
  if (!recording || !t) throw new LiveFailure('nospeech', 'not recording');
  const released = Date.now();
  recording = false; vad = null; levelCb = null;
  if (maxTimer) clearTimeout(maxTimer);
  flushPending();
  send(JSON.stringify({ t: 'end' }));
  turn = null;
  if (mic) touchMic(mic);
  if (link) touchLink(link);
  const audio = concat(taken); taken = [];
  if (audio.length < RATE * 0.25) { t.settle({ text: '' }); throw new LiveFailure('nospeech', 'too short'); }
  const silent = !hasSpeech(audio);
  const connected = !!link && !link.dead;
  try {
    if (!connected) throw new Error('STT_CLOSED no connection');
    const text = await Promise.race([t.final, new Promise<string>((_, bad) => setTimeout(() => bad(new Error('STT_TIMEOUT no final text in time')), FINAL_WAIT_MS))]);
    if (!text.trim()) throw new LiveFailure('nospeech', 'empty');
    return { text, via: 'live', ms: Date.now() - released };
  } catch (e) {
    if (e instanceof LiveFailure) throw e;
    const why = e instanceof Error ? e.message : String(e);
    if (/^DEMO_LIMIT/.test(why)) throw new LiveFailure('demo', why);
    if (/^(TOO_MANY_ATTEMPTS|AI_BUSY)/.test(why)) throw new LiveFailure('quota', why);
    closeLink();
    if (silent) throw new LiveFailure('nospeech', `silent; live: ${why}`);
    if (/^(STT_AUTH|NOT_CONFIGURED|STT_CONNECT)/.test(why)) liveBroken(o.shopId);
    // Same audio to the backup recogniser — no need to speak again.
    try {
      const text = await transcribe(toWav(audio), o.lang, o.shopId);
      if (!text.trim()) throw new LiveFailure('nospeech', `live: ${why}; backup: empty`);
      return { text, via: 'backup', ms: Date.now() - released };
    } catch (e2) {
      if (e2 instanceof LiveFailure) throw e2;
      throw new LiveFailure('error', `live: ${why}; backup: ${e2 instanceof Error ? e2.message : String(e2)}`);
    }
  }
}

/** A quick tap instead of a hold: keep recording and stop by itself after the speaker goes quiet. */
export function liveTapMode() { if (vad) { vad.on = true; vad.totalMs = 0; } }

/** Finger slid off / screen hidden: drop this press without using it. */
export function cancelLive() {
  if (!recording) return;
  recording = false; vad = null; levelCb = null; pending = []; taken = [];
  if (maxTimer) clearTimeout(maxTimer);
  send(JSON.stringify({ t: 'cancel' }));
  turn?.settle({ text: '' });
  turn = null;
}

function concat(parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
/** True when some part of the recording is clearly louder than the quietest part (someone spoke). */
function hasSpeech(a: Int16Array): boolean {
  if (a.length < RATE * 0.25) return false;
  const win = 320, levels: number[] = [];
  for (let i = 0; i + win <= a.length; i += win) {
    let s = 0;
    for (let k = i; k < i + win; k++) s += (a[k] / 32768) ** 2;
    levels.push(Math.sqrt(s / win));
  }
  const sorted = [...levels].sort((x, y) => x - y);
  const floor = sorted[Math.floor(sorted.length * 0.1)] ?? 0;
  const peak = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  return peak > Math.max(0.006, floor * 2);
}
function toWav(s: Int16Array): Blob {
  const buf = new ArrayBuffer(44 + s.length * 2);
  const v = new DataView(buf);
  const str = (o: number, x: string) => { for (let i = 0; i < x.length; i++) v.setUint8(o + i, x.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + s.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, s.length * 2, true);
  for (let i = 0; i < s.length; i++) v.setInt16(44 + i * 2, s[i], true);
  return new Blob([buf], { type: 'audio/wav' });
}
