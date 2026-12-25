// 두 화면(더빙 연습, 녹음 테스트)이 같이 쓰는 부분. 각 화면은 run, stopRun, syncButtons, latencyChanged를 정의한다.
'use strict';
const $ = s => document.querySelector(s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const wait = ms => new Promise(r => setTimeout(r, ms));
const median = a => [...a].sort((x, y) => x - y)[a.length >> 1];
const video = $('#video');
const RATE = 48000, MAX_SEC = 600, TAIL = 0.3;

let toastTimer;
function toast(msg, ms = 4000) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

/* ---------- 설정 ---------- */
const cfg = Object.assign({ micId: '', channel: '0', origVol: 0.6, takeVol: 1, kbps: '192', latency: {}, labels: {}, lastKey: '' },
  JSON.parse(localStorage.getItem('dubtest') || '{}'));
const saveCfg = () => localStorage.setItem('dubtest', JSON.stringify(cfg));

/* ---------- 오디오 ----------
   원본 소리, 녹음, 되듣기를 모두 같은 오디오 시계에 예약한다.
   영상 화면은 소리를 끄고 그 시계를 따라가게 해서, 녹음마다 싱크 기준이 흔들리지 않는다. */
let ctx, origGain, takeGain;
async function ensureAudio() {
  if (!ctx) {
    ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
    origGain = ctx.createGain(); takeGain = ctx.createGain();
    origGain.gain.value = cfg.origVol; takeGain.gain.value = cfg.takeVol;
    origGain.connect(ctx.destination); takeGain.connect(ctx.destination);
    ctx.onstatechange = () => { if (ctx.state !== 'running' && run) { toast('오디오 장치가 멈춰서 재생을 끝냈어요'); stopRun(); } showEnv(); };
    ctx.loaded = ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([$('#recorderSrc').textContent], { type: 'text/javascript' })));
  }
  if (ctx.state !== 'running') await ctx.resume();
  await ctx.loaded;
}

/* ---------- 마이크 ---------- */
let mic = null;
function closeMic() {
  if (!mic) return;
  mic.track.onended = null; mic.track.stop(); mic.src.disconnect(); mic.node.disconnect(); mic.node.port.onmessage = null;
  mic = null; syncButtons();
}
async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia) return toast('이 주소에서는 마이크를 쓸 수 없어요. HTTPS나 localhost로 열어주세요');
  if (run) return toast('먼저 재생이나 녹음을 멈춰주세요');
  $('#connect').disabled = true;
  try {
    await ensureAudio(); closeMic();
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 }, sampleRate: { ideal: RATE } };
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: cfg.micId ? { ...audio, deviceId: { exact: cfg.micId } } : audio }); }
    catch (e) {
      if (!cfg.micId || !['OverconstrainedError', 'NotFoundError'].includes(e.name)) throw e;
      stream = await navigator.mediaDevices.getUserMedia({ audio });
      toast('전에 쓰던 장치가 없어서 기본 마이크로 연결했어요. 장치를 확인하세요');
    }
    const track = stream.getAudioTracks()[0], set = track.getSettings();
    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'recorder', { channelCountMode: 'max' });
    src.connect(node).connect(ctx.destination);          // 출력은 항상 무음. 처리가 돌게 하려고 연결만 한다.
    node.port.onmessage = onRecorder;
    node.port.postMessage({ type: 'channel', channel: +cfg.channel });
    mic = { stream, track, src, node, set, key: set.deviceId || track.label };
    track.onended = () => { toast('마이크 연결이 끊겼어요', 8000); if (run?.rec) stopRun(); closeMic(); };
    cfg.micId = set.deviceId || ''; cfg.labels[mic.key] = track.label; cfg.lastKey = mic.key; saveCfg();
    await listMics(); setLatKey(mic.key); showApplied(); showEnv();
  } catch (e) {
    toast(e.name === 'NotAllowedError' ? '마이크 권한이 막혀 있어요. 주소창 왼쪽 아이콘에서 허용해 주세요' : '마이크를 열 수 없어요: ' + (e.message || e.name), 8000);
  } finally { $('#connect').disabled = false; syncButtons(); }
}
async function listMics() {
  const devs = (await navigator.mediaDevices?.enumerateDevices?.() || []).filter(d => d.kind === 'audioinput' && d.label);
  if (!devs.length) return;
  $('#mic').innerHTML = devs.map(d => `<option value="${esc(d.deviceId)}">${esc(d.label)}</option>`).join('');
  if (devs.some(d => d.deviceId === cfg.micId)) $('#mic').value = cfg.micId;
}
function showApplied() {
  const s = mic.track.getSettings();
  const off = v => v === undefined ? '<span class="warn">브라우저가 알려주지 않음</span>' : v ? '<span class="bad">켜짐</span>' : '<span class="ok">꺼짐</span>';
  $('#applied').innerHTML = [['장치', esc(mic.track.label)], ['에코 제거', off(s.echoCancellation)], ['소음 억제', off(s.noiseSuppression)],
    ['자동 음량', off(s.autoGainControl)], ['채널 수', s.channelCount ?? '-'], ['샘플레이트', s.sampleRate ? s.sampleRate + ' Hz' : '-']]
    .map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('');
}
let clipUntil = 0;
function showLevel({ peaks, channels }) {
  const ch = +cfg.channel;
  peaks.forEach((p, i) => {
    const el = $('#m' + i), used = ch === -1 || ch === i, db = 20 * Math.log10(p + 1e-9);
    el.classList.toggle('off', !used || i >= channels);
    const bar = el.querySelector('i');
    bar.style.transform = `scaleX(${clamp((db + 60) / 60, 0, 1)})`;
    bar.style.background = db > -3 ? 'var(--rec)' : db > -12 ? 'var(--warn)' : 'var(--ok)';
    el.lastElementChild.textContent = i >= channels ? '없음' : db < -90 ? '무음' : db.toFixed(0) + ' dB';
    if (used && p >= 0.985) clipUntil = performance.now() + 2000;
  });
  const c = performance.now() < clipUntil, el = $('#clip');
  el.classList.toggle('bad', c);
  el.textContent = c ? '소리가 찢어졌어요(클리핑). 인터페이스 게인을 낮추세요.'
    : ch === 1 && channels < 2 ? '이 장치는 채널이 하나라 1번 소리를 써요.' : '가장 큰 소리가 -12 ~ -6 dB쯤이면 적당해요.';
}

/* ---------- 마이크 원신호 ----------
   크롬은 마이크 소리를 AudioWorklet으로 넘기는 길에서 가끔 수 ms를 빠뜨린다(원신호는 멀쩡함).
   그래서 소리는 트랙에서 직접 받고, AudioWorklet 녹음은 싱크 위치를 맞추는 기준으로 쓴다. */
function tapTrack(channel) {
  if (!window.MediaStreamTrackProcessor) return null;
  const track = mic.track.clone(), reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1000 }).readable.getReader();
  const tap = { chunks: [], times: [], rate: 0, stop() { track.stop(); reader.cancel().catch(() => {}); } };
  (async () => {
    for (;;) {
      const { value: d, done } = await reader.read(); if (done) return;
      tap.rate ||= d.sampleRate;
      const get = c => { const x = new Float32Array(d.numberOfFrames); d.copyTo(x, { planeIndex: c, format: 'f32-planar' }); return x; };
      const two = d.numberOfChannels > 1, x = get(channel === 1 && two ? 1 : 0);
      if (channel === -1 && two) { const y = get(1); for (let i = 0; i < x.length; i++) x[i] = (x[i] + y[i]) / 2; }
      tap.times.push(d.timestamp / 1e6); d.close(); tap.chunks.push(x);
    }
  })().catch(e => { tap.error = e; });
  return tap;
}
function join(chunks) {
  const out = new Float32Array(chunks.reduce((a, c) => a + c.length, 0)); let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
// 조각의 시각은 원래 몇 ms씩 떨린다. 앞뒤 0.5초를 비교해 계속 밀린 채로 남을 때만 빠진 것으로 보고 무음으로 채운다.
function fillLost({ chunks, times, rate }) {
  let n = 0; const late = chunks.map((c, i) => { const v = times[i] - n / rate; n += c.length; return v; });
  const span = Math.max(10, Math.ceil(0.5 * rate / (n / chunks.length))), out = []; let since = 0;
  chunks.forEach((c, i) => {
    if (i - since >= 1 && chunks.length - i >= 10 && late[i] - late[i - 1] > 0.004) {
      const gap = Math.min(...late.slice(i, i + span)) - Math.min(...late.slice(Math.max(since, i - span), i));
      if (gap > 0.004) { out.push(new Float32Array(Math.round(gap * rate))); since = i; }
    }
    out.push(c);
  });
  return join(out);
}
function firstGap(x) { let z = 0; for (let i = 0; i < x.length; i++) { if (x[i] !== 0) z = 0; else if (++z === 128) return i - 127; } return x.length; }
function countGaps(x) { let z = 0, t = 0; for (let i = 0; i <= x.length; i++) { if (x[i] === 0) z++; else { if (z >= 128) t += z; z = 0; } } return t; }
// 원신호를 기준 녹음(ref)과 같은 위치로 옮긴다. 확실히 겹치지 않으면 null.
async function alignTap(tap, ref) {
  if (!tap || tap.error || !tap.chunks.length) return null;
  let raw = fillLost(tap);
  if (tap.rate !== RATE) {
    const off = new OfflineAudioContext(1, Math.ceil(raw.length * RATE / tap.rate), RATE), b = off.createBuffer(1, raw.length, tap.rate);
    b.copyToChannel(raw, 0); const n = off.createBufferSource(); n.buffer = b; n.connect(off.destination); n.start();
    raw = (await off.startRendering()).getChannelData(0);
  }
  // 빠진 곳이 없는 앞 5초 안에서 가장 소리가 큰 0.5초를 골라 비교한다.
  const W = RATE / 2, limit = Math.min(firstGap(ref), RATE * 5, ref.length);
  if (limit < W) return null;
  let at = 0, best = -1;
  for (let s = 0; s + W <= limit; s += W / 4) { let e = 0; for (let i = s; i < s + W; i++) e += ref[i] * ref[i]; if (e > best) { best = e; at = s; } }
  const step = 7, lo = -RATE / 10, hi = RATE;
  let top = 0, shift = 0, er = 0; for (let i = 0; i < W; i += step) er += ref[at + i] ** 2;
  if (!er) return null;
  for (let l = lo; l < hi; l++) {
    const o = at + l; if (o < 0 || o + W > raw.length) continue;
    let c = 0, e = 0; for (let i = 0; i < W; i += step) { const v = raw[o + i]; c += v * ref[at + i]; e += v * v; }
    const k = c / Math.sqrt(e * er + 1e-30); if (k > top) { top = k; shift = l; }
  }
  if (top < 0.8) return null;
  const out = new Float32Array(Math.min(ref.length, raw.length - shift)), from = Math.max(0, -shift);
  out.set(raw.subarray(from + shift, out.length + shift), from);
  return { pcm: out, match: top };
}

const fmt = t => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
function startNode(buffer, gain, at, offset, c = ctx) {
  const n = c.createBufferSource(); n.buffer = buffer; n.connect(gain);
  if (offset < buffer.duration) n.start(at, Math.max(0, offset));
  return n;
}
async function seekVideo(t) {
  if (Math.abs(video.currentTime - t) < 0.001 && !video.seeking) return;
  const done = new Promise(ok => video.addEventListener('seeked', ok, { once: true }));
  video.currentTime = t; await Promise.race([done, wait(3000)]);
}

/* ---------- 녹음 담기 ---------- */
let current = null;
function onRecorder({ data: m }) {
  if (m.type === 'level') return showLevel(m);
  if (!current || m.id !== current.id) return;
  if (m.type === 'pcm') current.chunks.push(m.pcm); else current.resolve(m);
}
// t0(오디오 시각)에 영상 위치 from부터 녹음을 시작한다. tap은 t0보다 먼저 열어 둔 원신호.
function beginRec(t0, from, tap) {
  const rec = { id: crypto.randomUUID(), tap, chunks: [], at: new Date().toISOString(), t0, from, key: mic.key, clock: [] };
  rec.done = new Promise(ok => rec.resolve = ok);
  mic.node.port.postMessage({ type: 'start', id: rec.id, frame: Math.round(t0 * RATE) });
  return current = rec;
}
function clockTick(rec) {
  const ts = ctx.getOutputTimestamp();
  if (ts.performanceTime) rec.clock.push(ts.performanceTime - ts.contextTime * 1000);
}
async function endRec(rec) {
  mic?.node.port.postMessage({ type: 'stop', id: rec.id });
  const info = await Promise.race([rec.done, wait(1500)]) || { firstFrame: Math.round(rec.t0 * RATE), partial: true };   // 장치가 사라졌으면 받은 데까지
  rec.tap?.stop();
  try {
    const ref = join(rec.chunks);
    if (!ref.length) { toast('녹음된 소리가 없어요. 마이크 연결을 확인하세요', 8000); return null; }
    const raw = await alignTap(rec.tap, ref).catch(() => null), pcm = raw?.pcm || ref;
    let peak = 0, clips = 0; for (const v of pcm) { const a = Math.abs(v); if (a > peak) peak = a; if (a >= 0.985) clips++; }
    const k = rec.clock, w = Math.min(10, k.length >> 1);
    // 오디오 시계가 실제 시간보다 밀린 양. 재생 장치가 끊기면 커진다.
    const slipMs = w ? median(k.slice(-w)) - median(k.slice(0, w)) : 0;
    return { pcm, videoStartMs: (rec.from + info.firstFrame / RATE - rec.t0) * 1000,
      stats: { lost: countGaps(pcm), refLost: countGaps(ref), match: raw?.match || 0, clips, peak, slipMs, partial: !!info.partial } };
  } finally { if (current === rec) current = null; }
}
function problems({ stats: s }) {
  const bad = [];
  if (!s.match) bad.push('원신호를 못 써서 예비 녹음을 저장함');
  if (s.partial) bad.push('장치가 끊겨 받은 데까지만 저장됨');
  if (s.lost) bad.push(`입력 빠짐 ${(s.lost / RATE * 1000).toFixed(1)}ms`);
  if (Math.abs(s.slipMs) > 20) bad.push(`오디오 시계 밀림 ${s.slipMs.toFixed(0)}ms`);
  if (s.clips) bad.push(`클리핑 ${s.clips}샘플`);
  return bad;
}
/* ---------- MP3 ---------- */
let worker, jobs = new Map(), delayPromise;
function encode(pcm, kbps) {
  if (!worker) {
    worker = new Worker(URL.createObjectURL(new Blob([$('#encoderSrc').textContent], { type: 'text/javascript' })));
    const wasm = Uint8Array.from(atob($('#mp3wasm').textContent.trim()), c => c.charCodeAt(0)).buffer;
    worker.postMessage({ type: 'init', wasm });
    worker.onmessage = ({ data: m }) => { const j = jobs.get(m.id); jobs.delete(m.id); m.error ? j.no(Error(m.error)) : j.ok(m.blob); };
    worker.onerror = e => { for (const j of jobs.values()) j.no(Error(e.message || '변환기가 멈췄어요')); jobs.clear(); worker = null; };
  }
  return new Promise((ok, no) => { const id = crypto.randomUUID(); jobs.set(id, { ok, no }); worker.postMessage({ type: 'encode', id, pcm, sampleRate: RATE, kbps }); });
}
// MP3 앞에 붙는 무음 길이를 딱 소리 하나로 직접 잰다.
function measureDelay() {
  return delayPromise ||= (async () => {
    const pcm = new Float32Array(RATE), pos = RATE / 2; pcm[pos] = 0.9;
    const dec = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await (await encode(pcm, 192)).arrayBuffer());
    const d = dec.getChannelData(0); let at = 0; for (let i = 1; i < d.length; i++) if (Math.abs(d[i]) > Math.abs(d[at])) at = i;
    return (at - pos) / RATE * 1000;
  })().catch(e => { delayPromise = null; throw e; });
}
function wav(t) {
  const n = t.pcm.length, v = new DataView(new ArrayBuffer(44 + n * 2)), s = (o, x) => [...x].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, t.sampleRate, true); v.setUint32(28, t.sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(clamp(t.pcm[i], -1, 1) * 32767), true);
  return new Blob([v.buffer], { type: 'audio/wav' });
}
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/* ---------- 싱크 보정 ---------- */
let latKey = cfg.lastKey, latTimer;
function setLatKey(k) { latKey = k; showLat(); }
function showLat() {
  const v = cfg.latency[latKey] || 0; $('#lat').value = v; $('#latNum').value = v;
  $('#latDev').textContent = latKey ? `이 값은 "${cfg.labels[latKey] || '알 수 없는 장치'}"에 저장돼요.` : '마이크를 연결하면 장치별로 저장돼요.';
  for (const el of document.querySelectorAll('#lat,#latNum,[data-d]')) el.disabled = !latKey;
}
function setLat(v) {
  cfg.latency[latKey] = clamp(Math.round(v) || 0, -200, 500); saveCfg(); showLat();
  clearTimeout(latTimer); latTimer = setTimeout(latencyChanged, 150);
}

/* ---------- 환경 ---------- */
async function showEnv() {
  const ua = navigator.userAgent; let os = '알 수 없음', br = (ua.match(/Chrome\/([\d.]+)/) || [])[1];
  br = br ? 'Chrome ' + br : '크롬이 아니에요';
  if (/Mac OS X ([\d_]+)/.test(ua)) os = 'macOS (버전 확인 안 됨)'; else if (/Windows/.test(ua)) os = 'Windows';
  try {
    const h = await navigator.userAgentData.getHighEntropyValues(['platformVersion', 'fullVersionList']);
    os = `${h.platform} ${h.platformVersion}`;
    const b = h.fullVersionList.find(x => /Google Chrome|Microsoft Edge/.test(x.brand)) || h.fullVersionList.find(x => x.brand === 'Chromium'); if (b) br = `${b.brand} ${b.version}`;
  } catch { /* 지원하지 않는 브라우저 */ }
  const rows = [['운영체제', os], ['브라우저', br], ['오디오', ctx ? `${ctx.sampleRate} Hz, ${ctx.state === 'running' ? '작동 중' : '멈춤'}` : '아직 시작 안 함']];
  if (ctx) rows.push(['출력 지연(추정)', ((ctx.baseLatency + (ctx.outputLatency || 0)) * 1000).toFixed(0) + ' ms']);
  let aac = false;
  try { aac = (await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: RATE, numberOfChannels: 2, bitrate: 192000 })).supported; } catch { /* WebCodecs 없음 */ }
  rows.push(['AAC 압축 지원', aac ? '예' : '아니요']);
  const outs = (await navigator.mediaDevices?.enumerateDevices?.() || []).filter(d => d.kind === 'audiooutput' && d.label);
  if (outs.length) rows.push(['소리 출력', (outs.find(d => d.deviceId === 'default') || outs[0]).label]);
  $('#env').innerHTML = rows.map(([a, b]) => `<dt>${a}</dt><dd>${esc(b)}</dd>`).join('');
}


/* ---------- 마이크 화면 ---------- */
function syncMic() {
  for (const s of ['#mic', '#channel']) $(s).disabled = !!run;
  $('#connect').textContent = mic ? '다시 연결' : '연결';
  if (!mic) { for (const i of [0, 1]) { $('#m' + i + ' i').style.transform = 'scaleX(0)'; $('#m' + i).lastElementChild.textContent = '-'; } $('#applied').innerHTML = ''; }
}
function initMic() {
  $('#channel').value = cfg.channel;
  $('#connect').onclick = openMic;
  $('#mic').onchange = e => { cfg.micId = e.target.value; saveCfg(); openMic(); };
  $('#channel').onchange = e => { cfg.channel = e.target.value; saveCfg(); mic?.node.port.postMessage({ type: 'channel', channel: +cfg.channel }); };
  $('#lat').oninput = e => setLat(+e.target.value);
  $('#latNum').onchange = e => setLat(+e.target.value);
  for (const b of document.querySelectorAll('[data-d]')) b.onclick = () => setLat((cfg.latency[latKey] || 0) + +b.dataset.d);
  navigator.mediaDevices?.addEventListener?.('devicechange', () => { listMics(); showEnv(); });
  showLat(); syncMic(); showEnv(); listMics();
}
