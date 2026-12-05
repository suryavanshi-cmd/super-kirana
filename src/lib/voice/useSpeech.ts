'use client';
// Speech input for every mic in the app.
//
//   native  — the phone's own recogniser (Safari on iPhone, Chrome on Android/desktop): instant, free,
//             nothing uploaded by us.
//   stream  — preferred when it is set up: the live hold-to-talk mic (Sarvam realtime through our
//             voice-stream function, see ./stream.ts). Text while speaking, final ~0.5 s after release.
//   cloud   — backup for browsers without one (Chrome/Firefox/Edge on iPhone, the iPhone home-screen
//             app, in-app browsers), or when the native one is switched off / lacks the language:
//             records one command on the phone, trims it, sends ~100–200 KB to our speech-to-text
//             function (Gemini). Typically 1–2 s.
//
// Microphone permission is handled for Android Chrome and iPhone Safari (see ../mic.ts).
import { useCallback, useEffect, useRef, useState } from 'react';
import { micState, platform, requestMic, type Platform } from '../mic';
import { AppError } from '../api';
import { useSession } from '../session';
import { cloudSpeechAvailable, transcribe } from './cloud';
import { canRecord, recordCommand, type Recording } from './recorder';
import { cancelLive, liveAvailable, LiveFailure, liveTapMode, releaseAll, startLive, stopLive, prepareLive } from './stream';

export type SpeechStatus = 'checking' | 'idle' | 'asking' | 'listening' | 'thinking' | 'unsupported' | 'denied' | 'siri' | 'insecure'
  | 'tapAgain' | 'nospeech' | 'busy' | 'lang' | 'quota' | 'demo' | 'error';
export type SpeechLang = 'mr-IN' | 'hi-IN' | 'en-IN';
export type SpeechMode = 'native' | 'cloud' | 'stream';

interface Rec {
  lang: string; interimResults: boolean; continuous: boolean; maxAlternatives: number;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
}
const ctor = (): (new () => Rec) | null => {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: new () => Rec; webkitSpeechRecognition?: new () => Rec };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};
export const LANG_KEY = 'sk.voiceLang';
export function savedLang(fallback: SpeechLang): SpeechLang {
  try { const v = localStorage.getItem(LANG_KEY); if (v === 'mr-IN' || v === 'hi-IN' || v === 'en-IN') return v; } catch { /* private mode */ }
  return fallback;
}

/** onFinal gets every alternative for the sentence, best first. terms: item names to spell right (≤ 50). */
export function useSpeech(lang: SpeechLang, onFinal: (alternatives: string[]) => void, terms: string[] = []) {
  const { shop } = useSession();
  const shopId = shop?.id ?? null;
  const [status, setStatus] = useState<SpeechStatus>('checking');
  const [interim, setInterim] = useState('');
  const [level, setLevel] = useState(0);
  const [os, setOs] = useState<Platform>('other');
  const [mode, setMode] = useState<SpeechMode>('native');
  const [cause, setCause] = useState('');
  const rec = useRef<Rec | null>(null);
  const recording = useRef<Recording | null>(null);
  const micOk = useRef(false);
  const final = useRef(onFinal);
  final.current = onFinal;
  const termsRef = useRef(terms);
  termsRef.current = terms.slice(0, 50);
  const owns = useRef(false);                       // this mic started the live recording
  const starting = useRef<Promise<void> | null>(null);
  const stopping = useRef(false);

  useEffect(() => {
    let alive = true;
    setOs(platform());
    const native = !!ctor();
    if (native) { setMode('native'); setStatus('idle'); }
    else if (canRecord() && shopId) { setMode('cloud'); setStatus('checking'); }
    else setStatus('unsupported');
    void micState().then((m) => { micOk.current = m === 'granted'; if (m === 'denied') setStatus('denied'); });
    if (canRecord() && shopId) {
      // The live mic when it is set up; otherwise the phone's own recogniser, then the backup.
      void liveAvailable(shopId).then(async (live) => {
        if (!alive) return;
        if (live) { setMode('stream'); setStatus((s) => (s === 'checking' || s === 'unsupported' ? 'idle' : s)); return; }
        const ok = await cloudSpeechAvailable(shopId);         // also wakes the backup
        if (alive && !native) setStatus(ok ? 'idle' : 'unsupported');
      });
    }
    // Hidden screen: drop an unfinished press and turn the microphone off.
    const onHide = () => { if (document.visibilityState === 'hidden' && owns.current) { owns.current = false; cancelLive(); setStatus('idle'); setInterim(''); } };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      alive = false;
      document.removeEventListener('visibilitychange', onHide);
      rec.current?.abort(); recording.current?.stop();
      if (owns.current) { owns.current = false; cancelLive(); }
    };
  }, [shopId]);

  const liveFailed = useCallback((e: unknown) => {
    owns.current = false;
    setInterim(''); setLevel(0);
    if (e instanceof LiveFailure) {
      setCause(e.cause_);
      setStatus(e.kind === 'nospeech' ? 'nospeech' : e.kind === 'denied' ? 'denied' : e.kind === 'unavailable' ? 'busy'
        : e.kind === 'demo' ? 'demo' : e.kind === 'quota' ? 'quota' : 'error');
      if (e.kind === 'denied') micOk.current = false;
    } else { setCause(e instanceof Error ? e.message : String(e)); setStatus('error'); }
  }, []);

  /** Release (hold mode), quiet (tap mode) or the time limit: get the final text. */
  const stopStream = useCallback(async () => {
    if (!owns.current || stopping.current || !shopId) return;
    stopping.current = true;
    try {
      await starting.current;                  // the press may end before the microphone was open
      if (!owns.current) return;
      setStatus('thinking'); setLevel(0);
      const r = await stopLive({ shopId, lang });
      owns.current = false;
      setInterim('');
      setStatus('idle');
      final.current([r.text]);
    } catch (e) { liveFailed(e); }
    finally { stopping.current = false; }
  }, [lang, shopId, liveFailed]);

  const startStream = useCallback((hold: boolean) => {
    if (!shopId || owns.current) return;
    setInterim(''); setLevel(0); setCause('');
    setStatus('listening');
    owns.current = true;
    const p = startLive({
      shopId, lang, terms: termsRef.current, tapMode: !hold,
      onPartial: (txt) => setInterim(txt), onLevel: (v) => setLevel(v), onAutoStop: () => { void stopStream(); },
    }).then(() => { micOk.current = true; }, (e) => { liveFailed(e); });
    starting.current = p;
    void p.finally(() => { if (starting.current === p) starting.current = null; });
  }, [lang, shopId, stopStream, liveFailed]);

  /** Opens the live connection before the first press, so the first word is heard straight away. */
  const prepare = useCallback(() => {
    if (mode === 'stream' && shopId) prepareLive({ shopId, lang, terms: termsRef.current });
  }, [mode, shopId, lang]);
  /** Turns the microphone and connection off (when a mic panel closes). */
  const release = useCallback(() => { if (!owns.current) releaseAll(); }, []);
  /** A quick tap instead of a hold: keep listening and stop by itself when the speaker goes quiet. */
  const handsFree = useCallback(() => { if (mode === 'stream' && owns.current) liveTapMode(); }, [mode]);

  /** The native recogniser cannot help here (off, language missing): use the backup from now on. */
  const switchToCloud = useCallback(async (): Promise<boolean> => {
    if (!canRecord() || !shopId || !(await cloudSpeechAvailable(shopId))) return false;
    setMode('cloud');
    return true;
  }, [shopId]);

  const startCloud = useCallback(() => {
    if (!shopId) return;
    setInterim(''); setLevel(0);
    setStatus('listening');
    const r = recordCommand((v) => setLevel(v));
    recording.current = r;
    void r.done.then(async (res) => {
      recording.current = null;
      setLevel(0);
      if (res.error === 'denied') { setStatus('denied'); return; }
      if (res.error) { setCause(`recorder: ${res.error}`); setStatus('busy'); return; }
      if (!res.wav) { setStatus('nospeech'); return; }
      micOk.current = true;
      setStatus('thinking');
      try {
        const text = await transcribe(res.wav, lang, shopId);
        if (!text) { setStatus('nospeech'); return; }
        setStatus('idle');
        final.current([text]);
      } catch (e) {
        const code = e instanceof Error ? e.message : '';
        setCause(e instanceof AppError ? [e.reason, `#${e.ref}`].filter(Boolean).join(' ') : code);
        setStatus(code === 'DEMO_LIMIT' ? 'demo' : code === 'AI_BUSY' || code === 'TOO_MANY_ATTEMPTS' ? 'quota' : 'error');
      }
    });
  }, [lang, shopId]);

  const start = useCallback(async (opts?: { hold?: boolean }) => {
    if (mode === 'stream') { startStream(!!opts?.hold); return; }
    if (mode === 'cloud') { startCloud(); return; }
    const C = ctor();
    if (!C) { if (await switchToCloud()) startCloud(); else setStatus('unsupported'); return; }
    rec.current?.abort();
    const ios = platform() === 'ios';
    // iPhone: Safari asks for the microphone itself, and start() must run right inside the tap.
    if (!micOk.current && !ios) {
      setStatus('asking');
      const r = await requestMic();
      if (r === 'denied') { setStatus('denied'); return; }
      if (r === 'insecure') { setStatus('insecure'); return; }
      micOk.current = true;
    }
    const r = new C();
    r.lang = lang; r.interimResults = true; r.continuous = false; r.maxAlternatives = 3;
    r.onresult = (e) => {
      let live = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) final.current(Array.from({ length: res.length }, (_, k) => res[k].transcript.trim()).filter(Boolean));
        else live += res[0].transcript;
      }
      setInterim(live);
    };
    r.onerror = (e) => {
      if (e.error === 'service-not-allowed' || e.error === 'language-not-supported') {
        // Dictation switched off on the iPhone, or this language not available on the phone:
        // quietly use the backup; the next tap records with it.
        void switchToCloud().then((ok) => setStatus(ok ? 'tapAgain' : e.error === 'service-not-allowed' ? (ios ? 'siri' : 'denied') : 'lang'));
        return;
      }
      setCause(`speech: ${e.error}`);
      setStatus(e.error === 'not-allowed' ? (micOk.current && ios ? 'tapAgain' : 'denied')
        : e.error === 'no-speech' ? 'nospeech' : e.error === 'aborted' ? 'idle'
          : e.error === 'audio-capture' ? 'busy' : 'error');
    };
    r.onend = () => { setInterim(''); setStatus((s) => (s === 'listening' ? 'idle' : s)); };
    rec.current = r;
    setStatus('listening'); setCause('');
    try { r.start(); } catch { setStatus('tapAgain'); }
  }, [lang, mode, startCloud, startStream, switchToCloud]);

  /** Native: stop listening. Cloud: finish the recording now and send it. */
  const stop = useCallback(() => { rec.current?.stop(); recording.current?.stop(); void stopStream(); }, [stopStream]);
  /** Finger slid off the button: drop this press. */
  const cancel = useCallback(() => {
    if (owns.current) { owns.current = false; cancelLive(); setInterim(''); setLevel(0); setStatus('idle'); return; }
    rec.current?.abort(); recording.current?.stop();
  }, []);
  const retry = useCallback(() => { micOk.current = false; void start(); }, [start]);
  return { status, interim, level, os, mode, cause, start, stop, cancel, retry, prepare, release, handsFree };
}
