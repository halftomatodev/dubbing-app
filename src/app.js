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

/* ---------- 영상 ---------- */
let clip = null;   // { name, dur, buffer }
async function openFile(file) {
  if (!file || run) return;
  if (file.size > 600e6) return toast('파일이 너무 커요. 연습할 장면만 잘라서 열어주세요', 8000);
  toast('영상을 읽는 중이에요…', 60000);
  try {
    await ensureAudio();
    const url = URL.createObjectURL(file);
    if (video.src) URL.revokeObjectURL(video.src);
    clip = null; syncButtons();
    await new Promise((ok, no) => { video.onloadedmetadata = ok; video.onerror = () => no(Error('크롬이 재생할 수 없는 형식이에요')); video.src = url; });
    if (video.duration > MAX_SEC) throw Error('10분이 넘어요. 연습할 장면만 잘라서 열어주세요');
    let buffer = null;
    try { buffer = await ctx.decodeAudioData(await file.arrayBuffer()); } catch { /* 소리 없는 영상 */ }
    clip = { name: file.name, dur: video.duration, buffer };
    video.hidden = false; $('#empty').hidden = true;
    $('#seek').max = clip.dur; setPos(0);
    toast(buffer ? '영상을 열었어요' : '영상에서 소리를 읽지 못했어요. 화면만 재생돼요');
  } catch (e) { toast('영상을 열 수 없어요: ' + e.message, 8000); }
  syncButtons();
}
const fmt = t => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
let position = 0;
function showPos(t) { position = t; $('#seek').value = t; $('#time').textContent = `${fmt(t)} / ${fmt(clip?.dur || 0)}`; }
function setPos(t) { t = clamp(t, 0, clip?.dur || 0); if (clip) video.currentTime = t; showPos(t); }

/* ---------- 재생과 녹음 ---------- */
let run = null, starting = false;
const runPos = () => run.from + Math.max(0, ctx.currentTime - run.t0);
function takeStart(take, src) {   // 테이크가 놓일 영상 위치(초)
  return (take.videoStartMs - (cfg.latency[take.deviceKey] || 0) - (src === 'mp3' ? take.encoderDelayMs : 0)) / 1000;
}
function startNode(buffer, gain, at, offset) {
  const n = ctx.createBufferSource(); n.buffer = buffer; n.connect(gain);
  if (offset < buffer.duration) n.start(at, Math.max(0, offset));
  return n;
}
function scheduleTake() {
  const r = run; r.takeNode?.disconnect();
  const at = Math.max(r.t0, ctx.currentTime + 0.02), rel = r.from + (at - r.t0) - takeStart(r.take, r.src);
  r.takeNode = rel >= 0 ? startNode(r.takeBuf, takeGain, at, rel) : startNode(r.takeBuf, takeGain, at - rel, 0);
}
async function start({ record = false, take = null } = {}) {
  if (run || starting || (record && current)) return;
  starting = true;
  try {
    await ensureAudio();
    if (record && !mic) return toast('먼저 마이크를 연결하세요');
    const useClip = clip && (!take || !take.videoName || take.videoName === clip.name);
    const src = $('#source').value;
    let takeBuf = null;
    if (take) {
      if (src === 'mp3' && !take.mp3) return toast('아직 MP3가 준비되지 않았어요');
      if (src === 'mp3') takeBuf = await ctx.decodeAudioData(await take.mp3.arrayBuffer());
      else { takeBuf = ctx.createBuffer(1, take.pcm.length, take.sampleRate); takeBuf.copyToChannel(take.pcm, 0); }
      if (take.videoName && !useClip) toast(`${take.videoName} 영상을 열면 겹쳐 들을 수 있어요. 지금은 녹음만 들려요`);
    }
    let from = take ? take.videoStartMs / 1000 : useClip ? position : 0;
    if (useClip && !take && from > clip.dur - 0.1) from = 0;
    if (useClip) await seekVideo(from);
    const tap = record ? tapTrack(+cfg.channel) : null;
    const t0 = Math.ceil((ctx.currentTime + 0.2) * RATE) / RATE;
    const end = take ? Math.max(from, takeStart(take, src)) + takeBuf.duration : useClip ? clip.dur : from + MAX_SEC;
    run = { t0, from, end, useClip, take, takeBuf, src, clock: [] };
    if (useClip) {
      if (clip.buffer) run.origNode = startNode(clip.buffer, origGain, t0, from);
      setTimeout(() => { if (run?.t0 === t0) video.play().catch(() => {}); }, Math.max(0, (t0 - ctx.currentTime) * 1000));
    }
    if (take) scheduleTake();
    if (record) {
      const rec = run.rec = { id: crypto.randomUUID(), tap, chunks: [], at: new Date().toISOString(), t0, from, key: mic.key,
        videoName: useClip ? clip.name : '', clock: run.clock };
      rec.done = new Promise(ok => rec.resolve = ok);
      mic.node.port.postMessage({ type: 'start', id: rec.id, frame: Math.round(t0 * RATE) });
      current = rec; $('#recBadge').hidden = false;
    }
    run.timer = setInterval(tick, 50);
  } catch (e) { toast('재생할 수 없어요: ' + e.message, 8000); }
  finally { starting = false; syncButtons(); }
}
async function seekVideo(t) {
  if (Math.abs(video.currentTime - t) < 0.001 && !video.seeking) return;
  const done = new Promise(ok => video.addEventListener('seeked', ok, { once: true }));
  video.currentTime = t; await Promise.race([done, wait(3000)]);
}
function tick() {
  if (!run) return;
  const ts = ctx.getOutputTimestamp();
  if (ts.performanceTime) run.clock.push(ts.performanceTime - ts.contextTime * 1000);
  const p = runPos();
  if (run.useClip) {
    showPos(Math.min(p, clip.dur));
    if (!video.paused && !video.ended && ctx.currentTime > run.t0) {       // 화면을 오디오 시계에 맞춘다
      const err = video.currentTime - (p - (ctx.outputLatency || 0));
      if (Math.abs(err) > 0.5 && !video.seeking) { video.playbackRate = 1; video.currentTime = p; }
      else video.playbackRate = Math.abs(err) > 0.02 ? clamp(1 - err, 0.8, 1.2) : 1;
    }
  } else $('#time').textContent = fmt(p);
  if (p >= run.end + (run.rec ? TAIL : 0)) stopRun();
}
let current = null;
async function stopRun() {
  const r = run; if (!r) return;
  run = null; clearInterval(r.timer);
  for (const n of [r.origNode, r.takeNode]) if (n) n.disconnect();
  if (r.useClip) { video.pause(); video.playbackRate = 1; setPos(r.rec || r.take ? r.from : Math.min(r.from + Math.max(0, ctx.currentTime - r.t0), clip.dur)); }
  $('#recBadge').hidden = true; syncButtons();
  if (r.rec) {
    mic?.node.port.postMessage({ type: 'stop', id: r.rec.id });
    const info = await Promise.race([r.rec.done, wait(1500)]);   // 장치가 사라졌으면 받은 데까지 저장
    r.rec.tap?.stop();
    await finishTake(r.rec, info || { firstFrame: Math.round(r.t0 * RATE), partial: true });
    if (current === r.rec) current = null;
    syncButtons();
  }
}
function onRecorder({ data: m }) {
  if (m.type === 'level') return showLevel(m);
  if (!current || m.id !== current.id) return;
  if (m.type === 'pcm') current.chunks.push(m.pcm); else current.resolve(m);
}
async function finishTake(rec, info) {
  const ref = join(rec.chunks);
  if (!ref.length) return toast('녹음된 소리가 없어요. 마이크 연결을 확인하세요', 8000);
  const raw = await alignTap(rec.tap, ref).catch(() => null), pcm = raw?.pcm || ref;
  let peak = 0, clips = 0; for (const v of pcm) { const a = Math.abs(v); if (a > peak) peak = a; if (a >= 0.985) clips++; }
  const k = rec.clock, w = Math.min(10, k.length >> 1);
  // 오디오 시계가 실제 시간보다 밀린 양. 재생 장치가 끊기면 커진다.
  const slipMs = w ? median(k.slice(-w)) - median(k.slice(0, w)) : 0;
  const take = { id: rec.id, no: (takes[0]?.no || 0) + 1, recordedAt: rec.at, videoName: rec.videoName, deviceKey: rec.key, sampleRate: RATE, pcm,
    videoStartMs: (rec.from + info.firstFrame / RATE - rec.t0) * 1000, encoderDelayMs: 0, mp3: null,
    stats: { lost: countGaps(pcm), refLost: countGaps(ref), match: raw?.match || 0, clips, peak, slipMs, partial: !!info.partial } };
  takes.unshift(take); renderTakes();
  try { await store.put(take); } catch (e) { toast('브라우저에 보관하지 못했어요. 창을 닫기 전에 WAV로 내려받으세요: ' + e.message, 15000); }
  await encodeTake(take);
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
async function encodeTake(t) {
  t.busy = true; t.error = ''; renderTakes();
  try {
    const kbps = +cfg.kbps;
    t.encoderDelayMs = await measureDelay(); t.mp3 = await encode(t.pcm, kbps); t.kbps = kbps;
    if (takes.includes(t)) await store.put(t);
  } catch (e) { t.error = e.message; }
  t.busy = false; renderTakes();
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

/* ---------- 보관 (IndexedDB) ---------- */
const store = {
  db: null,
  open() {
    return this.db ||= new Promise((ok, no) => {
      const r = indexedDB.open('dub-recorder-test', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('takes', { keyPath: 'id' });
      r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
    });
  },
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((ok, no) => { const t = db.transaction('takes', mode), r = fn(t.objectStore('takes')); t.oncomplete = () => ok(r.result); t.onerror = t.onabort = () => no(t.error || Error('저장 공간 오류')); });
  },
  put(t) { const { busy, error, ...x } = t; return this.tx('readwrite', s => s.put(x)); },
  del(id) { return this.tx('readwrite', s => s.delete(id)); },
  all() { return this.tx('readonly', s => s.getAll()); },
};
let takes = [];
function renderTakes() {
  $('#takes').innerHTML = takes.map(t => {
    const s = t.stats, bad = [];
    if (!s.match) bad.push('원신호를 못 써서 예비 녹음을 저장함');
    if (s.partial) bad.push('장치가 끊겨 받은 데까지만 저장됨');
    if (s.lost) bad.push(`입력 빠짐 ${(s.lost / t.sampleRate * 1000).toFixed(1)}ms`);
    if (Math.abs(s.slipMs) > 20) bad.push(`오디오 시계 밀림 ${s.slipMs.toFixed(0)}ms`);
    if (s.clips) bad.push(`클리핑 ${s.clips}샘플`);
    const mp3 = t.busy ? 'MP3 변환 중' : t.error ? 'MP3 변환 실패: ' + esc(t.error) : `MP3 ${t.kbps}kbps, ${(t.mp3?.size / 1024 || 0).toFixed(0)}KB, 앞 무음 ${t.encoderDelayMs.toFixed(1)}ms`;
    return `<div class="take" data-id="${t.id}"><b>녹음 ${t.no}</b> · ${fmt(t.pcm.length / t.sampleRate)} · ${bad.length ? `<span class="bad">${bad.join(', ')}</span>` : '<span class="ok">끊김 없음</span>'}
      <div class="meta">${new Date(t.recordedAt).toLocaleString('ko-KR')} · ${t.videoName ? esc(t.videoName) + ' ' + fmt(t.videoStartMs / 1000) + '부터' : '영상 없이 녹음'} · 최대 ${(20 * Math.log10(s.peak + 1e-9)).toFixed(0)}dB<br>${mp3}</div>
      <div class="row"><button data-a="play">${t.videoName ? '겹쳐 듣기' : '듣기'}</button><button data-a="mp3" ${t.mp3 && !t.busy ? '' : 'disabled'}>MP3 받기</button><button data-a="wav">WAV 받기</button><button data-a="enc" ${t.busy ? 'disabled' : ''}>다시 변환</button><button data-a="del">삭제</button></div></div>`;
  }).join('') || '<p class="note">녹음하면 여기에 쌓여요. 새로고침해도 남아 있어요.</p>';
}
$('#takes').onclick = async e => {
  const a = e.target.dataset.a, t = a && takes.find(x => x.id === e.target.closest('.take').dataset.id); if (!t) return;
  const name = `녹음${t.no}_${t.recordedAt.slice(0, 19).replace(/[:T]/g, '-')}`;
  if (a === 'play') { if (run?.rec) return toast('녹음을 먼저 멈춰주세요'); await stopRun(); setLatKey(t.deviceKey); start({ take: t }); }
  if (a === 'mp3') download(t.mp3, name + '.mp3');
  if (a === 'wav') download(wav(t), name + '.wav');
  if (a === 'enc') run?.rec ? toast('녹음이 끝난 뒤에 변환할 수 있어요') : encodeTake(t);
  if (a === 'del' && confirm(`녹음 ${t.no}을 삭제할까요? 되돌릴 수 없어요.`)) {
    if (run?.take === t) stopRun();
    try { await store.del(t.id); takes = takes.filter(x => x !== t); renderTakes(); } catch (err) { toast('삭제하지 못했어요: ' + err.message); }
  }
};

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
  clearTimeout(latTimer); latTimer = setTimeout(() => { if (run?.take) scheduleTake(); }, 120);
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

/* ---------- 화면 연결 ---------- */
function syncButtons() {
  $('#play').disabled = !run && !clip; $('#play').textContent = run && !run.rec ? '정지' : '재생';
  if (run?.rec) $('#play').disabled = true;
  $('#rec').disabled = !run?.rec && (!mic || !!run || !!current); $('#rec').textContent = run?.rec ? '■ 녹음 끝' : '● 녹음'; $('#rec').classList.toggle('on', !!run?.rec);
  $('#seek').disabled = !clip || !!run;
  for (const s of ['#mic', '#channel', '#file']) $(s).disabled = !!run;
  $('#connect').textContent = mic ? '다시 연결' : '연결';
  if (!mic) { for (const i of [0, 1]) { $('#m' + i + ' i').style.transform = 'scaleX(0)'; $('#m' + i).lastElementChild.textContent = '-'; } $('#applied').innerHTML = ''; }
}
$('#connect').onclick = openMic;
$('#mic').onchange = e => { cfg.micId = e.target.value; saveCfg(); openMic(); };
$('#channel').onchange = e => { cfg.channel = e.target.value; saveCfg(); mic?.node.port.postMessage({ type: 'channel', channel: +cfg.channel }); };
$('#play').onclick = () => run ? stopRun() : start();
$('#rec').onclick = () => run ? stopRun() : start({ record: true });
$('#file').onchange = e => { openFile(e.target.files[0]); e.target.value = ''; };
$('#seek').oninput = e => setPos(+e.target.value);
$('#origVol').oninput = e => { cfg.origVol = +e.target.value; if (ctx) origGain.gain.value = cfg.origVol; saveCfg(); };
$('#takeVol').oninput = e => { cfg.takeVol = +e.target.value; if (ctx) takeGain.gain.value = cfg.takeVol; saveCfg(); };
$('#kbps').onchange = e => { cfg.kbps = e.target.value; saveCfg(); };
$('#lat').oninput = e => setLat(+e.target.value);
$('#latNum').onchange = e => setLat(+e.target.value);
for (const b of document.querySelectorAll('[data-d]')) b.onclick = () => setLat((cfg.latency[latKey] || 0) + +b.dataset.d);
addEventListener('dragover', e => { e.preventDefault(); $('#stage').classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('#stage').classList.remove('over'); });
addEventListener('drop', e => { e.preventDefault(); $('#stage').classList.remove('over'); openFile(e.dataTransfer.files[0]); });
addEventListener('beforeunload', e => { if (run?.rec || current) e.preventDefault(); });
navigator.mediaDevices?.addEventListener?.('devicechange', () => { listMics(); showEnv(); });

(async () => {
  $('#channel').value = cfg.channel; $('#origVol').value = cfg.origVol; $('#takeVol').value = cfg.takeVol; $('#kbps').value = cfg.kbps;
  showLat(); syncButtons(); showEnv(); listMics();
  try { takes = (await store.all()).sort((a, b) => b.no - a.no); } catch (e) { toast('보관된 녹음을 읽지 못했어요: ' + e.message, 8000); }
  renderTakes();
  navigator.storage?.persist?.();
  for (const t of takes) if (!t.mp3) await encodeTake(t);
})();
