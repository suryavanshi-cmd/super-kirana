'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { MicHelp, speechLabel } from './mic-help';
import { Button, Icon, Input, Segmented } from './ui';
import type { Product } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { parseBillCommand, type BillOp, type CmdLine } from '@/lib/voice/billcmd';
import { LANG_KEY, savedLang, useSpeech, type SpeechLang } from '@/lib/voice/useSpeech';

/** The shop's item names for the recogniser (≤ 50). Kept stable while billing so the open connection is reused. */
function termsFor(products: Product[]): string[] {
  const out: string[] = [];
  for (const p of products) {
    if (!p.is_active) continue;
    const v = (p.name_mr ?? p.name).trim();
    if (v && v.length <= 64 && !out.includes(v)) out.push(v);
    if (out.length >= 50) break;
  }
  return out;
}

/**
 * Hold-to-talk bill entry: hold the big button, say the items ("2 किलो साखर, 1 लिटर तेल"), let go —
 * they go straight into the bill (Undo is shown). A quick tap also works: it then stops by itself
 * when the speaker goes quiet. Changes work the same way ("साखर काढा", "तेल 180 रुपये करा").
 */
export function BillVoice({ lines, products, onApply, onClose }: {
  lines: CmdLine[]; products: Product[];
  onApply: (ops: BillOp[], heard: string, how: 'voice' | 'typed') => void; onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [lang, setLang] = useState<SpeechLang>(() => savedLang(locale === 'en-IN' ? 'en-IN' : 'mr-IN'));
  const [typed, setTyped] = useState('');
  const [missed, setMissed] = useState<string[]>([]);
  const [heard, setHeard] = useState('');
  const [held, setHeld] = useState(false);
  const pressAt = useRef(0);
  const pointer = useRef<number | null>(null);
  const terms = useMemo(() => termsFor(products), [products]);

  function run(alternatives: string[], how: 'voice' | 'typed') {
    let best = { text: alternatives[0] ?? '', ops: [] as BillOp[], unknown: [] as string[] };
    for (const a of alternatives) {
      const r = parseBillCommand(a, lines, products);
      if (r.ops.length > best.ops.length || (r.ops.length === best.ops.length && r.unknown.length < best.unknown.length)) best = { text: a, ...r };
    }
    setMissed(best.unknown);
    if (how === 'voice') setHeard(best.text);
    if (best.ops.length) onApply(best.ops, best.text, how);
  }
  const speech = useSpeech(lang, (alts) => run(alts, 'voice'), terms);
  const listening = speech.status === 'listening';
  const busy = speech.status === 'asking' || speech.status === 'thinking';

  // Open the live connection as soon as the panel shows; turn the mic off when it closes.
  const { prepare, release } = speech;
  useEffect(() => { if (terms.length || products.length === 0) prepare(); }, [prepare, terms, products.length]);   // reopens once the item names arrive
  useEffect(() => () => release(), [release]);

  function down(e: React.PointerEvent<HTMLButtonElement>) {
    if (busy || e.button > 0) return;
    if (listening) { speech.stop(); return; }           // second tap of a quick-tap recording
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointer.current = e.pointerId;
    pressAt.current = Date.now();
    setHeld(true); setMissed([]); setHeard('');
    try { navigator.vibrate?.(25); } catch { /* not supported */ }
    void speech.start({ hold: true });                   // inside the press: phones only allow audio here
  }
  function up(e: React.PointerEvent<HTMLButtonElement>) {
    if (pointer.current !== e.pointerId) return;
    pointer.current = null;
    setHeld(false);
    if (Date.now() - pressAt.current < 350) { speech.handsFree(); return; }   // a quick tap: hands-free
    try { navigator.vibrate?.(15); } catch { /* not supported */ }
    speech.stop();
  }
  function lost(e: React.PointerEvent<HTMLButtonElement>) {
    if (pointer.current !== e.pointerId) return;
    pointer.current = null;
    setHeld(false);
    speech.stop();                                       // the system took the touch: keep what was said
  }

  const label = listening ? (held ? speech.interim || t('bv.release') : speech.interim || t('bv.tapMode')) : speechLabel(t, speech, t('bv.hold'));

  return (
    <div className="mt-3 rounded-2xl border-2 border-brand-600 bg-brand-50 p-3" data-testid="bill-voice">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="font-bold">{t('bv.title')}</h2>
        <button type="button" onClick={onClose} aria-label={t('bv.close')} className="flex h-10 w-10 items-center justify-center rounded-full hover:bg-white"><Icon name="x" className="h-5 w-5" /></button>
      </div>
      <Segmented label={t('vo.lang')} value={lang} onChange={(v: SpeechLang) => { setLang(v); try { localStorage.setItem(LANG_KEY, v); } catch { /* ignore */ } }}
        options={[{ value: 'mr-IN', label: 'मराठी' }, { value: 'hi-IN', label: 'हिंदी' }, { value: 'en-IN', label: 'English' }]} />
      {speech.status !== 'unsupported' && speech.status !== 'checking' && (
        <div className="my-4 flex flex-col items-center gap-2">
          <button type="button" data-testid="bill-mic" disabled={busy}
            onPointerDown={down} onPointerUp={up} onPointerCancel={lost} onContextMenu={(e) => e.preventDefault()}
            onClick={(e) => { if (e.detail === 0) { if (listening) speech.stop(); else void speech.start(); } }}   // keyboard
            aria-label={listening ? t('vo.stop') : t('bv.hold')} aria-pressed={listening}
            style={{ touchAction: 'none', WebkitUserSelect: 'none', userSelect: 'none', WebkitTouchCallout: 'none' }}
            className={`relative flex h-24 w-24 items-center justify-center rounded-full text-white shadow-lg transition-transform ${listening ? 'scale-110 bg-red-600' : busy ? 'bg-slate-400' : 'bg-brand-600 active:scale-95'}`}>
            {listening && <span className="absolute inset-0 rounded-full border-4 border-red-300" style={{ transform: `scale(${1 + Math.min(speech.level, 1) * 0.35})`, transition: 'transform 80ms linear' }} aria-hidden="true" />}
            <Icon name="mic" className="h-11 w-11" />
          </button>
          <p className="min-h-6 text-center text-base font-semibold" aria-live="polite">{label}</p>
          {!listening && heard && <p className="text-center text-sm text-muted" data-testid="bill-heard">{t('bv.heard', { t: heard })}</p>}
        </div>
      )}
      <MicHelp status={speech.status} os={speech.os} onRetry={speech.retry} cause={speech.cause} />
      <p className="mb-2 text-xs text-muted">{t('bv.holdHint')}</p>
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (typed.trim()) { run([typed.trim()], 'typed'); setTyped(''); } }}>
        <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={t('bv.type')} aria-label={t('bv.type')} maxLength={200} data-testid="bill-cmd" />
        <Button type="submit" variant="secondary" disabled={!typed.trim()}>{t('bv.apply')}</Button>
      </form>
      {missed.map((m) => <p key={m} className="mt-2 text-sm font-semibold text-due">{t('bv.notUnderstood', { t: m })}</p>)}
    </div>
  );
}
