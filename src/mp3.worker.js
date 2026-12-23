let ready;
self.onmessage = async ({ data: m }) => {
  if (m.type === 'init') { ready = self.WasmMediaEncoder.createEncoder('audio/mpeg', m.wasm); ready.catch(() => {}); return; }
  try {
    const enc = await ready, out = [];
    enc.configure({ sampleRate: m.sampleRate, channels: 1, bitrate: m.kbps });
    for (let i = 0; i < m.pcm.length; i += 48000) out.push(enc.encode([m.pcm.subarray(i, i + 48000)]).slice());
    out.push(enc.finalize().slice());
    self.postMessage({ id: m.id, blob: new Blob(out, { type: 'audio/mpeg' }) });
  } catch (e) { self.postMessage({ id: m.id, error: String(e && e.message || e) }); }
};
