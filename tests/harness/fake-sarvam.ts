// Stand-in for Sarvam's realtime speech-to-text socket (wss://api.sarvam.ai/speech-to-text-realtime/ws),
// used by the local stack. Push-to-talk only: speech_start … audio_input … speech_end → one final text.
// It checks what the real service needs: the key as a subprotocol, manual endpointing, 16 kHz linear16,
// base64 audio in ≤ 0.5 s pieces. While audio arrives it sends a partial; the final is FAKE_SPEECH_TEXT.
const TEXT = Deno.env.get('FAKE_SPEECH_TEXT') ?? '2 किलो साखर 3 साबण';
Deno.serve((req) => {
  const u = new URL(req.url);
  const proto = req.headers.get('sec-websocket-protocol') ?? '';
  if (!proto.startsWith('api-subscription-key.') || u.searchParams.get('endpointing') !== 'manual'
    || u.searchParams.get('sample_rate') !== '16000' || u.searchParams.get('encoding') !== 'linear16') return new Response('bad request', { status: 400 });
  const { socket, response } = Deno.upgradeWebSocket(req, { protocol: proto });
  let idx = -1, bytes = 0, open = false;
  socket.onopen = () => socket.send(JSON.stringify({ event: 'session.begin', request_id: crypto.randomUUID() }));
  socket.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.event === 'speech_start') { idx++; bytes = 0; open = true; }
    else if (m.event === 'audio_input') {
      const n = atob(m.audio).length;
      if (n > 16000) { socket.send(JSON.stringify({ event: 'error', code: 'chunk_too_large', message: 'chunk too large', is_fatal: false })); return; }
      bytes += n;
      if (open && bytes >= 6400 && bytes - n < 6400) socket.send(JSON.stringify({ event: 'transcript.partial', utterance_idx: idx, text: TEXT.split(' ').slice(0, 2).join(' ') }));
    } else if (m.event === 'speech_end') {
      open = false;
      const n = idx, b = bytes;
      setTimeout(() => socket.send(JSON.stringify({ event: 'transcript.final', utterance_idx: n, text: b > 0 ? TEXT : '' })), 150);
    } else if (m.event === 'ping') socket.send(JSON.stringify({ event: 'pong' }));
    else if (m.event === 'end') socket.close();
  };
  return response;
});
