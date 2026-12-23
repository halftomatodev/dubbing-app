'use strict';
function latencyChanged() { if (run?.take) scheduleTake(); }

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
let position = 0;
function showPos(t) { position = t; $('#seek').value = t; $('#time').textContent = `${fmt(t)} / ${fmt(clip?.dur || 0)}`; }
function setPos(t) { t = clamp(t, 0, clip?.dur || 0); if (clip) video.currentTime = t; showPos(t); }

/* ---------- 재생과 녹음 ---------- */
let run = null, starting = false;
const runPos = () => run.from + Math.max(0, ctx.currentTime - run.t0);
function takeStart(take, src) {   // 테이크가 놓일 영상 위치(초)
  return (take.videoStartMs - (cfg.latency[take.deviceKey] || 0) - (src === 'mp3' ? take.encoderDelayMs : 0)) / 1000;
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
    run = { t0, from, end, useClip, take, takeBuf, src };
    if (useClip) {
      if (clip.buffer) run.origNode = startNode(clip.buffer, origGain, t0, from);
      setTimeout(() => { if (run?.t0 === t0) video.play().catch(() => {}); }, Math.max(0, (t0 - ctx.currentTime) * 1000));
    }
    if (take) scheduleTake();
    if (record) { run.rec = beginRec(t0, from, tap); run.rec.videoName = useClip ? clip.name : ''; $('#recBadge').hidden = false; }
    run.timer = setInterval(tick, 50);
  } catch (e) { toast('재생할 수 없어요: ' + e.message, 8000); }
  finally { starting = false; syncButtons(); }
}
function tick() {
  if (!run) return;
  if (run.rec) clockTick(run.rec);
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
async function stopRun() {
  const r = run; if (!r) return;
  run = null; clearInterval(r.timer);
  for (const n of [r.origNode, r.takeNode]) if (n) n.disconnect();
  if (r.useClip) { video.pause(); video.playbackRate = 1; setPos(r.rec || r.take ? r.from : Math.min(r.from + Math.max(0, ctx.currentTime - r.t0), clip.dur)); }
  $('#recBadge').hidden = true; syncButtons();
  if (r.rec) {
    await finishTake(r.rec, await endRec(r.rec));
    syncButtons();
  }
}
async function finishTake(rec, got) {
  if (!got) return;
  const take = { id: rec.id, no: (takes[0]?.no || 0) + 1, recordedAt: rec.at, videoName: rec.videoName, deviceKey: rec.key, sampleRate: RATE, encoderDelayMs: 0, mp3: null, ...got };
  takes.unshift(take); renderTakes();
  try { await store.put(take); } catch (e) { toast('브라우저에 보관하지 못했어요. 창을 닫기 전에 WAV로 내려받으세요: ' + e.message, 15000); }
  await encodeTake(take);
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
    const s = t.stats, bad = problems(t);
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

/* ---------- 화면 연결 ---------- */
function syncButtons() {
  $('#play').disabled = !run && !clip; $('#play').textContent = run && !run.rec ? '정지' : '재생';
  if (run?.rec) $('#play').disabled = true;
  $('#rec').disabled = !run?.rec && (!mic || !!run || !!current); $('#rec').textContent = run?.rec ? '■ 녹음 끝' : '● 녹음'; $('#rec').classList.toggle('on', !!run?.rec);
  $('#seek').disabled = !clip || !!run;
  $('#file').disabled = !!run; syncMic();
}
$('#play').onclick = () => run ? stopRun() : start();
$('#rec').onclick = () => run ? stopRun() : start({ record: true });
$('#file').onchange = e => { openFile(e.target.files[0]); e.target.value = ''; };
$('#seek').oninput = e => setPos(+e.target.value);
$('#origVol').oninput = e => { cfg.origVol = +e.target.value; if (ctx) origGain.gain.value = cfg.origVol; saveCfg(); };
$('#takeVol').oninput = e => { cfg.takeVol = +e.target.value; if (ctx) takeGain.gain.value = cfg.takeVol; saveCfg(); };
$('#kbps').onchange = e => { cfg.kbps = e.target.value; saveCfg(); };
addEventListener('dragover', e => { e.preventDefault(); $('#stage').classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('#stage').classList.remove('over'); });
addEventListener('drop', e => { e.preventDefault(); $('#stage').classList.remove('over'); openFile(e.dataTransfer.files[0]); });
addEventListener('beforeunload', e => { if (run?.rec || current) e.preventDefault(); });

(async () => {
  $('#origVol').value = cfg.origVol; $('#takeVol').value = cfg.takeVol; $('#kbps').value = cfg.kbps;
  initMic(); syncButtons();
  try { takes = (await store.all()).sort((a, b) => b.no - a.no); } catch (e) { toast('보관된 녹음을 읽지 못했어요: ' + e.message, 8000); }
  renderTakes();
  navigator.storage?.persist?.();
  for (const t of takes) if (!t.mp3) await encodeTake(t);
})();
