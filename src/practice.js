'use strict';
Object.assign(cfg, { bgVol: 0.8, vocVol: 1, guideVol: 0, preroll: 2, subOn: true, autoHear: true, roles: {}, lastProject: '', ...cfg });
const COLORS = ['#ff8a5c', '#6fb7ff', '#8ddb8c', '#e79bea', '#ffd166', '#7fe0d8', '#ff9db0', '#b9b4ff'];

/* ---------- 브라우저 보관함: 폴더 기억, 아직 파일로 못 쓴 녹음 ---------- */
const box = {
  open() {
    return this.db ||= new Promise((ok, no) => {
      const r = indexedDB.open('dub-practice-app', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('pending', { keyPath: 'id' }); };
      r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
    });
  },
  async tx(name, mode, fn) {
    const db = await this.open();
    return new Promise((ok, no) => { const t = db.transaction(name, mode), r = fn(t.objectStore(name)); t.oncomplete = () => ok(r.result); t.onerror = t.onabort = () => no(t.error || Error('저장 공간 오류')); });
  },
};

/* ---------- 프로젝트 폴더 ---------- */
let P = null;             // 열려 있는 프로젝트 { dir, data, bg, voc, bufs }
let projects = [], cur = 0, rootDir = null;
const line = () => P?.data.lines[cur];
const charOf = l => P.data.characters.findIndex(c => c.id === l.characterId);
const color = l => COLORS[Math.max(0, charOf(l)) % COLORS.length];
const picked = l => l.takes.find(t => t.id === l.selectedTake);
const exists = (dir, name, kind = 'File') => dir[`get${kind}Handle`](name).then(h => h, () => null);

async function pickFolder() {
  if (!window.showDirectoryPicker) return toast('이 브라우저는 폴더 열기를 지원하지 않아요. 컴퓨터의 크롬에서 열어주세요', 8000);
  try {
    let dir = rootDir;
    if (dir && !P && await dir.requestPermission({ mode: 'readwrite' }) !== 'granted') return;     // 전에 고른 폴더 다시 허용
    if (!dir || P) dir = await showDirectoryPicker({ id: 'dub', mode: 'readwrite' });
    await openRoot(dir);
  } catch (e) { if (e.name !== 'AbortError') toast('폴더를 열 수 없어요: ' + e.message, 8000); }
}
async function openRoot(dir) {
  const found = [];
  if (await exists(dir, 'project.json')) found.push(dir);
  else {
    const inner = await exists(dir, '프로젝트', 'Directory') || dir;
    for await (const h of inner.values()) if (h.kind === 'directory' && await exists(h, 'project.json')) found.push(h);
  }
  if (!found.length) return toast('이 폴더에는 처리된 영상이 없어요. PC에서 영상처리.bat을 먼저 실행하세요', 9000);
  rootDir = dir; projects = found.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  await box.tx('kv', 'readwrite', s => s.put(dir, 'root'));
  $('#project').innerHTML = projects.map((p, i) => `<option value="${i}">${esc(p.name)}</option>`).join(''); $('#project').hidden = false;
  $('#folder').textContent = '다른 폴더 열기';
  await openProject(Math.max(0, projects.findIndex(p => p.name === cfg.lastProject)));
}
async function readData(dir) { return JSON.parse(await (await (await dir.getFileHandle('project.json')).getFile()).text()); }
async function writeFile(dir, name, data) {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  try { await w.write(data); await w.close(); } catch (e) { await w.abort().catch(() => {}); throw e; }
}
async function openProject(i) {
  if (run || current || exporting) return;
  const dir = projects[i]; $('#project').value = i; toast('프로젝트를 여는 중이에요…', 120000);
  try {
    await ensureAudio().catch(() => {});
    P = null; syncButtons();
    const file = async n => (await dir.getFileHandle(n)).getFile();
    const decode = async n => ctx.decodeAudioData(await (await file(n)).arrayBuffer());
    const data = await readData(dir), clip = await file('video.mp4');
    const [bg, voc] = [await decode('background.wav'), await decode('vocals.wav')];
    if (video.src) URL.revokeObjectURL(video.src);
    await new Promise((ok, no) => { video.onloadedmetadata = ok; video.onerror = () => no(Error('영상을 재생할 수 없어요')); video.src = URL.createObjectURL(clip); });
    P = { dir, data, bg, voc, bufs: new Map(), dur: Math.min(video.duration, bg.duration) };
    cfg.lastProject = dir.name; saveCfg();
    video.hidden = false; $('#empty').hidden = true; $('#seek').max = P.dur; cur = 0;
    renderRoles(); if (!inRole(line())) move(1, true); select(cur); renderList();
    toast(`대사 ${data.lines.length}개를 열었어요`);
    await flushPending();
  } catch (e) { toast('프로젝트를 열 수 없어요: ' + e.message, 9000); }
  syncButtons();
}
// 저장할 때마다 파일을 다시 읽고 바뀐 부분만 고쳐 써서, 다른 컴퓨터에서 고친 내용을 덮어쓰지 않는다.
let saving = Promise.resolve();
function change(fn, proj = P) {
  const job = saving.then(async () => {
    $('#saveState').textContent = '저장 중…';
    const data = await readData(proj.dir); const out = fn(data);
    if (out === false) return;
    await writeFile(proj.dir, 'project.json', JSON.stringify(data, null, 2));
    if (P === proj) { const id = line()?.id; P.data = data; cur = Math.max(0, data.lines.findIndex(l => l.id === id)); renderList(); showLine(); }
    $('#saveState').textContent = '저장됨';
  });
  saving = job.catch(() => {});
  return job.catch(e => { $('#saveState').textContent = '저장 실패'; toast('저장하지 못했어요: ' + e.message, 9000); throw e; });
}

/* ---------- 녹음 저장 ---------- */
async function savePending(p, proj) {
  p.encoderDelayMs = await measureDelay();
  const blob = await encode(p.pcm, +cfg.kbps);
  const takesDir = await proj.dir.getDirectoryHandle('takes', { create: true });
  const l = (await readData(proj.dir)).lines.find(x => x.id === p.lineId);
  if (!l) throw Error('이 대사가 프로젝트에서 없어졌어요');
  let n = Math.max(0, ...l.takes.map(t => +t.id.slice(1))) + 1, id, file;
  for (;; n++) { id = 'T' + String(n).padStart(2, '0'); file = `${p.lineId}_${id}.mp3`; if (!await exists(takesDir, file)) break; }
  await writeFile(takesDir, file, blob);
  const take = { id, file: 'takes/' + file, videoStartMs: +p.videoStartMs.toFixed(3), latencyOffsetMs: cfg.latency[p.deviceKey] || 0,
    encoderDelayMs: +p.encoderDelayMs.toFixed(3), durationMs: Math.round(p.pcm.length / RATE * 1000), recordedAt: p.recordedAt, deviceKey: p.deviceKey, problems: p.problems };
  const buf = ctx.createBuffer(1, p.pcm.length, RATE); buf.copyToChannel(p.pcm, 0);
  proj.bufs.set(take.file, { buf, exact: true });
  await change(d => { const x = d.lines.find(y => y.id === p.lineId); x.takes.push(take); x.selectedTake = id; }, proj);
  await box.tx('pending', 'readwrite', s => s.delete(p.id));
}
async function flushPending() {
  const proj = P, list = (await box.tx('pending', 'readonly', s => s.getAll())).filter(p => p.project === proj.dir.name);
  let left = 0; for (const p of list) try { await savePending(p, proj); } catch { left++; }
  if (list.length) toast(left ? `파일로 저장하지 못한 녹음이 ${left}개 있어요. 브라우저에 보관 중이에요` : `지난번에 저장하지 못한 녹음 ${list.length}개를 파일로 저장했어요`, 9000);
}

/* ---------- 재생과 녹음 ---------- */
let run = null, starting = false, position = 0, vocGain;
const runPos = () => run.from + Math.max(0, ctx.currentTime - run.t0);
async function takeBuffer(t, proj = P) {
  let b = proj.bufs.get(t.file);
  if (!b) {
    const f = await (await (await proj.dir.getDirectoryHandle('takes')).getFileHandle(t.file.split('/').pop())).getFile();
    b = { buf: await ctx.decodeAudioData(await f.arrayBuffer()), exact: false }; proj.bufs.set(t.file, b);
  }
  return b;
}
const takeAt = (t, exact) => (t.videoStartMs - t.latencyOffsetMs - (exact ? 0 : t.encoderDelayMs)) / 1000;
// 원본 목소리를 구간별로 줄인다. cuts: [시작, 끝, 음량]
function shapeVocals(g, cuts, t0, from, base) {
  const at = t => cuts.reduce((v, [a, b, k]) => t >= a && t < b ? Math.min(v, k) : v, base);
  g.cancelScheduledValues(0); g.setValueAtTime(at(from + 0.012), t0);
  for (const t of [...new Set(cuts.flatMap(c => [c[0], c[1]]))].sort((a, b) => a - b)) {
    if (t <= from + 0.012) continue;
    g.setValueAtTime(at(t - 0.011), t0 + t - from - 0.01); g.linearRampToValueAtTime(at(t), t0 + t - from);
  }
}
// 이 구간에서 쓸 녹음과, 원본 목소리를 줄일 구간을 모은다.
async function gather(proj, pick, from = 0, to = Infinity) {
  const cuts = [], mine = []; let missing = 0;
  for (const l of proj.data.lines) {
    const t = pick(l); if (!t || l.endMs / 1000 < from - 1 || l.startMs / 1000 > to + 1) continue;
    try { mine.push([t, await takeBuffer(t, proj)]); cuts.push([l.startMs / 1000 - 0.05, l.endMs / 1000 + 0.05, 0]); } catch { missing++; }
  }
  return { cuts, mine, missing };
}
// 배경음, 원본 목소리, 내 녹음을 t0에 영상 위치 from부터 나오게 예약한다. 듣기와 MP4 내보내기가 같이 쓴다.
function schedule({ proj, cuts, mine, t0, from, bg, voc, take, base, c = ctx, until = Infinity }) {
  shapeVocals(voc.gain, cuts, t0, from, base);
  const nodes = [startNode(proj.bg, bg, t0, from, c), startNode(proj.voc, voc, t0, from, c)];
  for (const [t, b] of mine) { const at = takeAt(t, b.exact); if (at < until && at + b.buf.duration > from) nodes.push(at >= from ? startNode(b.buf, take, t0 + at - from, 0, c) : startNode(b.buf, take, t0, from - at, c)); }
  return nodes;
}
async function play({ kind, from, to, target = null, cmp: c = null }) {   // kind: dub | orig | rec
  if (run || starting || exporting || !P || (kind === 'rec' && current)) return;
  starting = true; syncButtons();
  try {
    await ensureAudio();
    if (kind === 'rec' && !mic) { await openMic(); if (!mic) return; }
    vocGain ||= (() => { const g = ctx.createGain(); g.connect(ctx.destination); return g; })();
    from = clamp(from, 0, Math.max(0, P.dur - 0.05)); to = Math.min(to, P.dur);
    const { cuts, mine, missing } = await gather(P, l => kind === 'orig' || (kind === 'rec' && l === target) ? null : picked(l), from, to);
    if (kind === 'rec') cuts.push([target.startMs / 1000 - 0.05, target.endMs / 1000 + 0.05, cfg.guideVol]);
    if (missing) toast(`녹음 파일 ${missing}개를 찾지 못해 원본으로 들려줄게요. 드롭박스 동기화가 끝났는지 확인하세요`, 8000);
    await seekVideo(from);
    const tap = kind === 'rec' ? tapTrack(+cfg.channel) : null;
    const t0 = Math.ceil((ctx.currentTime + 0.2) * RATE) / RATE;
    origGain.gain.value = cfg.bgVol;
    const nodes = schedule({ proj: P, cuts, mine, t0, from, bg: origGain, voc: vocGain, take: takeGain, base: cfg.vocVol });
    run = { kind, t0, from, to, target, nodes, cmp: c }; showPos(from);
    setTimeout(() => { if (run?.t0 === t0) video.play().catch(() => {}); }, Math.max(0, (t0 - ctx.currentTime) * 1000));
    if (kind === 'rec') run.rec = beginRec(t0, from, tap);
    run.timer = setInterval(tick, 40);
  } catch (e) { toast('재생할 수 없어요: ' + e.message, 8000); }
  finally { starting = false; syncButtons(); }
}
function tick() {
  if (!run) return;
  if (run.rec) clockTick(run.rec);
  const p = runPos();
  if (!video.paused && !video.ended && ctx.currentTime > run.t0) {
    const err = video.currentTime - (p - (ctx.outputLatency || 0));
    if (Math.abs(err) > 0.5 && !video.seeking) { video.playbackRate = 1; video.currentTime = p; }
    else video.playbackRate = Math.abs(err) > 0.02 ? clamp(1 - err, 0.8, 1.2) : 1;
  }
  if (!run.target) {                       // 이어 보기: 지금 나오는 대사를 따라간다
    const i = P.data.lines.findLastIndex(l => l.startMs / 1000 - 0.3 <= p);
    if (i >= 0 && i !== cur) { cur = i; showLine(); markCur(); }
  }
  showPos(Math.min(p, P.dur)); drawWave(p);
  if (p >= run.to) run.cmp ? cmpNext(run.cmp) : stopRun();
}
async function stopRun(cancel = false, keepCmp = false) {
  if (!keepCmp) cmp = null;
  const r = run; if (!r) return;
  const p = runPos();
  run = null; clearInterval(r.timer); r.nodes.forEach(n => n.disconnect());
  video.pause(); video.playbackRate = 1;
  if (r.rec) {
    const proj = P, l = r.target, got = await endRec(r.rec);
    if (!cancel && got) {
      // 미리 재생한 앞부분은 잘라내고 대사 앞 0.5초부터 저장
      const cut = Math.max(0, Math.round((l.startMs - 500 - got.videoStartMs) / 1000 * RATE)), pcm = got.pcm.slice(cut);
      if (pcm.length < RATE * 0.6) toast('녹음이 너무 짧아서 저장하지 않았어요');
      else {
        const rec = { id: r.rec.id, project: proj.dir.name, lineId: l.id, pcm, videoStartMs: got.videoStartMs + cut / RATE * 1000, recordedAt: r.rec.at, deviceKey: r.rec.key, problems: problems(got) };
        try {
          await box.tx('pending', 'readwrite', s => s.put(rec)).catch(() => {});     // 파일 저장이 끝날 때까지 브라우저에도 보관
          await savePending(rec, proj);
          if (rec.problems.length) toast(rec.problems.join(', ') + '. 다시 녹음하는 게 좋아요', 7000);
          if (cfg.autoHear && P === proj && line()?.id === l.id && !run) { setTimeout(hearMine, 150); }
        } catch (e) { toast(`파일로 저장하지 못했어요(${e.message}). 녹음은 브라우저에 보관했고, 프로젝트를 다시 열면 저장해요`, 12000); }
      }
    }
  }
  if (r.target) backToLine(); else setPos(Math.min(p, P.dur));
  syncButtons();
}
const span = (l, before, after) => ({ from: l.startMs / 1000 - before, to: l.endMs / 1000 + after, target: l });
async function solo(kind, before, after) { if (run?.rec || current) return; await stopRun(); if (line()) play({ kind, ...span(line(), before, after) }); }
const hearMine = () => line() && picked(line()) ? solo('dub', 0.5, 0.7) : toast('이 대사는 아직 녹음이 없어요');
const hearOrig = () => solo('orig', 0.3, 0.3);
async function record() { if (run?.rec) return stopRun(); if (current) return; await stopRun(); if (line()) play({ kind: 'rec', ...span(line(), +cfg.preroll, 0.8) }); }
async function watch(kind) { if (run?.rec || current) return; if (run || cmp) return stopRun(); play({ kind, from: position >= P.dur - 0.2 ? 0 : position, to: P.dur }); }

/* ---------- 대사 이동 ---------- */
const inRole = l => !l || !cfg.roles[cfg.lastProject] || l.characterId === cfg.roles[cfg.lastProject];
async function select(i) {
  if (run?.rec || current) return;
  await stopRun(); cur = clamp(i, 0, P.data.lines.length - 1);
  backToLine(); showLine(); markCur(); syncButtons();
}
function move(d, quiet) {
  let i = cur + d; while (P.data.lines[i] && !inRole(P.data.lines[i])) i += d;
  if (!P.data.lines[i]) return quiet || toast(d > 0 ? '마지막 대사예요' : '첫 대사예요');
  if (quiet) cur = i; else select(i);
}
function backToLine() { if (line()) setPos(line().startMs / 1000); }
function setPos(t) { t = clamp(t, 0, P?.dur || 0); if (P) video.currentTime = t; showPos(t); drawWave(t); }

/* ---------- 화면 ---------- */
function showPos(t) {
  position = t; $('#seek').value = t; $('#time').textContent = `${fmt(t)} / ${fmt(P?.dur || 0)}`;
  const l = line(), sub = $('#sub'); sub.hidden = !l || !cfg.subOn; if (!l) return;
  const a = l.startMs / 1000, b = l.endMs / 1000, wait = run && t < a;
  if (run && !run.target && (t > b + 0.8 || t < a - 0.5)) sub.hidden = true;
  sub.classList.toggle('wait', !!wait);
  $('#subBar i').style.transform = `scaleX(${run ? clamp((t - a) / (b - a), 0, 1) : 0})`;
  const bd = $('#badge'); bd.hidden = !run?.rec && !run?.cmp;
  if (run?.cmp) { bd.className = 'cmp'; bd.textContent = run.kind === 'orig' ? '원본' : '내 녹음'; }
  if (run?.rec) { bd.className = wait ? 'ready' : 'on'; bd.textContent = wait ? `준비 ${Math.ceil(a - t)}` : '녹음 중'; }
}
function showLine() {
  const l = line(); if (!l) return;
  $('#subWho').textContent = P.data.characters[charOf(l)]?.name || ''; $('#subWho').style.color = color(l); $('#subText').textContent = l.text;
  $('#edText').value = l.text; $('#edStart').value = (l.startMs / 1000).toFixed(2); $('#edEnd').value = (l.endMs / 1000).toFixed(2);
  $('#edWho').innerHTML = P.data.characters.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('') + '<option value="+">새 인물 추가</option>'; $('#edWho').value = l.characterId;
  waveKey = ''; showPos(position); drawWave(position);
}
function renderRoles() {
  $('#charHint').hidden = P.data.characters.length < 2;
  $('#role').innerHTML = '<option value="">전체</option>' + P.data.characters.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  $('#role').value = cfg.roles[cfg.lastProject] || '';
  $('#chars').innerHTML = P.data.characters.map((c, i) => `<label><span class="dot" style="background:${COLORS[i % COLORS.length]}"></span><input value="${esc(c.name)}" data-c="${esc(c.id)}" aria-label="배역 이름">${P.data.lines.filter(l => l.characterId === c.id).length}개</label>`).join('');
}
function renderList() {
  renderRoles();
  $('#lines').innerHTML = P.data.lines.map((l, i) => `<div class="line ${inRole(l) ? '' : 'other'}" data-i="${i}">
    <div class="t">${fmt(l.startMs / 1000)}</div><div><div class="who"><span class="dot" style="background:${color(l)}"></span>${esc(P.data.characters[charOf(l)]?.name || '')}${l.check ? '<em>확인 필요</em>' : ''}${picked(l) ? '<span class="done">녹음됨</span>' : ''}</div>
    <div class="txt">${esc(l.text)}</div>${l.takes.length ? `<div class="tks">${l.takes.map(t => `<button data-t="${t.id}" class="${t.id === l.selectedTake ? 'on' : ''}" title="${esc((t.problems || []).join(', '))}">${+t.id.slice(1)}번${t.problems?.length ? ' ⚠' : ''}</button>`).join('')}</div>` : ''}</div></div>`).join('');
  markCur();
}
function markCur() {
  document.querySelector('.line.cur')?.classList.remove('cur');
  const el = document.querySelector(`.line[data-i="${cur}"]`); if (!el) return;
  el.classList.add('cur');
  const box = $('#lines'), a = el.getBoundingClientRect(), b = box.getBoundingClientRect();      // 페이지는 그대로 두고 목록만 움직인다
  if (a.top < b.top) box.scrollTop += a.top - b.top - 40; else if (a.bottom > b.bottom) box.scrollTop += a.bottom - b.bottom + 40;
}
let waveKey = '', waveImg = null;
function peaks(d, rate, a, b, n) {
  const out = new Float32Array(n), k = (b - a) * rate / n, s = Math.max(1, Math.floor(k / 60));
  for (let i = 0; i < n; i++) { let m = 0; const e = Math.min(d.length, (a * rate + (i + 1) * k) | 0); for (let j = Math.max(0, (a * rate + i * k) | 0); j < e; j += s) { const v = Math.abs(d[j]); if (v > m) m = v; } out[i] = m; }
  return out;
}
const view = l => ({ a: l.startMs / 1000 - 0.5, b: l.endMs / 1000 + 0.8 });      // 그림에 보이는 구간
// 위: 원본 목소리, 아래: 내 녹음
function drawWave(t) {
  const l = line(), c = $('#wave'); if (!l || !c.clientWidth) return; drawPitch(t);
  const { a, b } = view(l), w = c.clientWidth, h = 84, take = picked(l), tb = take && P.bufs.get(take.file);
  const key = [l.id, l.startMs, l.endMs, w, take?.file, take?.latencyOffsetMs, !!tb, cfg.vocVol, cfg.takeVol].join();
  if (key !== waveKey) {
    waveKey = key; waveImg = new OffscreenCanvas(w, h); const g = waveImg.getContext('2d');
    g.fillStyle = '#1a1f27'; const x = s => (s - a) / (b - a) * w; g.fillRect(x(l.startMs / 1000), 0, x(l.endMs / 1000) - x(l.startMs / 1000), h);
    const po = peaks(P.voc.getChannelData(0), P.voc.sampleRate, a, b, w).map(v => v * cfg.vocVol), o = tb && takeAt(take, tb.exact);
    const pm = tb ? peaks(tb.buf.getChannelData(0), tb.buf.sampleRate, a - o, b - o, w).map(v => v * cfg.takeVol) : [];
    const top = Math.max(0.05, ...po, ...pm);      // 같은 기준으로 그려서 크기 차이가 보이게
    const draw = (p, mid, col) => { g.fillStyle = col; p.forEach((v, i) => { const y = Math.max(0.5, v / top * 19); g.fillRect(i, mid - y, 1, y * 2); }); };
    draw(po, 21, '#8b939e');
    if (tb) draw(pm, 63, color(l));
    else if (take) takeBuffer(take).then(() => drawWave(position), () => {});
  }
  if (c.width !== w) c.width = w;
  const g = c.getContext('2d'); g.clearRect(0, 0, w, h); g.drawImage(waveImg, 0, 0);
  g.fillStyle = '#a3aab4'; g.font = '11px sans-serif'; g.fillText('원본', 6, 13); g.fillText(take ? '내 녹음' : '내 녹음 없음', 6, 55);
  if (t >= a && t <= b) { g.fillStyle = '#fff'; g.fillRect((t - a) / (b - a) * w, 0, 1.5, h); }
}
function syncButtons() {
  const busy = starting || !!exporting || (!run && !!current), rec = !!run?.rec, no = !P;
  for (const s of ['#prev', '#next', '#hearMine', '#hearOrig', '#playDub', '#playOrig', '#role', '#edSave', '#edSplit', '#edMerge']) $(s).disabled = no || rec || busy;
  if (P && !picked(line())) $('#hearMine').disabled = true;
  if (P && !rec && !busy) { $('#edSplit').disabled = !!line().takes.length; $('#edMerge').disabled = !P.data.lines[cur + 1] || !!(line().takes.length || P.data.lines[cur + 1].takes.length); }
  $('#compare').disabled = no || rec || (busy && !cmp) || !picked(line()); $('#compare').firstChild.textContent = cmp ? '그만 듣기 ' : '번갈아 듣기 ';
  $('#export').disabled = !exporting && (no || busy || !!run);
  $('#rec').disabled = no || busy; $('#rec').classList.toggle('on', rec);
  $('#rec').firstChild.textContent = rec ? '■ 녹음 끝 ' : P && line()?.takes.length ? '● 새로 녹음 ' : '● 녹음 ';
  const w = run && !run.target; if (!run && P) drawWave(position); $('#playDub').firstChild.textContent = w ? '정지 ' : '더빙으로 이어 보기 ';
  $('#seek').disabled = no || !!run; $('#project').disabled = $('#folder').disabled = !!run || busy;
  $('#micState').textContent = mic ? '연결됨: ' + mic.track.label : '연결 안 됨';
  if (!run) $('#badge').hidden = true;
  syncMic();
}

/* ---------- 고치기 ---------- */
const nextId = (list, p, n) => { let k = 1; while (list.some(x => x.id === p + String(k).padStart(n, '0'))) k++; return p + String(k).padStart(n, '0'); };
async function saveEdit() {
  const id = line().id, text = $('#edText').value.trim(), a = Math.round(+$('#edStart').value * 1000), b = Math.round(+$('#edEnd').value * 1000); let who = $('#edWho').value;
  if (!text) return toast('대사를 입력하세요'); if (!(b - a >= 100) || a < 0 || b > P.dur * 1000) return toast('시작과 끝 시간을 확인하세요');
  await change(d => {
    if (who === '+') { who = nextId(d.characters, 'c', 1); d.characters.push({ id: who, name: '인물 ' + who.slice(1) }); }
    Object.assign(d.lines.find(l => l.id === id), { text, startMs: a, endMs: b, characterId: who, check: false }); d.lines.sort((x, y) => x.startMs - y.startMs);
  });
  backToLine(); syncButtons();
}
async function splitLine() {
  const id = line().id, k = $('#edText').selectionStart, t = $('#edText').value, x = t.slice(0, k).trim(), y = t.slice(k).trim();
  if (!x || !y) return toast('대사 칸에서 나눌 곳을 눌러 커서를 두세요');
  await change(d => {
    const i = d.lines.findIndex(l => l.id === id), l = d.lines[i]; if (l.takes.length) return false;
    const m = Math.round(l.startMs + (l.endMs - l.startMs) * x.length / (x.length + y.length));
    d.lines.splice(i + 1, 0, { ...l, id: nextId(d.lines, 'L', 3), startMs: m, text: y, takes: [] }); Object.assign(l, { endMs: m, text: x });
  });
  toast('나눴어요. 나눈 시간은 글자 수로 어림했으니 시작과 끝을 확인하세요', 6000); syncButtons();
}
async function mergeLine() {
  const id = line().id;
  await change(d => { const i = d.lines.findIndex(l => l.id === id), l = d.lines[i], n = d.lines[i + 1]; if (!n || l.takes.length || n.takes.length) return false; l.text += ' ' + n.text; l.endMs = Math.max(l.endMs, n.endMs); d.lines.splice(i + 1, 1); });
  syncButtons();
}
function latencyChanged() {
  if (!P) return; const key = latKey, v = cfg.latency[key] || 0;
  if (P.data.lines.some(l => l.takes.some(t => t.deviceKey === key && t.latencyOffsetMs !== v)))
    change(d => { for (const l of d.lines) for (const t of l.takes) if (t.deviceKey === key) t.latencyOffsetMs = v; }).catch(() => {});
}

/* ---------- 화면 연결 ---------- */
const quiet = p => p.catch(() => {});
$('#folder').onclick = pickFolder;
$('#project').onchange = e => openProject(+e.target.value);
$('#prev').onclick = () => move(-1); $('#next').onclick = () => move(1);
$('#rec').onclick = record; $('#hearMine').onclick = hearMine; $('#hearOrig').onclick = hearOrig; $('#compare').onclick = compare; $('#export').onclick = exportMp4;
$('#playDub').onclick = () => watch('dub'); $('#playOrig').onclick = () => watch('orig');
$('#seek').oninput = e => { const t = +e.target.value, i = P.data.lines.findLastIndex(l => l.startMs / 1000 <= t); if (i >= 0 && i !== cur) { cur = i; showLine(); markCur(); syncButtons(); } setPos(t); };
$('#role').onchange = e => { cfg.roles[cfg.lastProject] = e.target.value; saveCfg(); renderList(); if (!inRole(line())) { cur = -1; move(1); } };
$('#subOn').onchange = e => { cfg.subOn = e.target.checked; saveCfg(); showPos(position); };
$('#loopAB').onchange = e => { cfg.loopAB = e.target.checked; saveCfg(); };
$('#pitchOn').onchange = e => { cfg.pitchOn = e.target.checked; saveCfg(); resetPitch(); drawPitch(position); };
$('#autoHear').onchange = e => { cfg.autoHear = e.target.checked; saveCfg(); };
$('#edSave').onclick = () => quiet(saveEdit()); $('#edSplit').onclick = () => quiet(splitLine()); $('#edMerge').onclick = () => quiet(mergeLine());
for (const k of ['bgVol', 'vocVol', 'guideVol', 'takeVol', 'preroll']) $('#' + k).oninput = e => {
  cfg[k] = clamp(+e.target.value || 0, +e.target.min, +e.target.max); saveCfg();
  if (ctx && k === 'bgVol') origGain.gain.value = cfg.bgVol; if (ctx && k === 'takeVol') takeGain.gain.value = cfg.takeVol; if (P && !run) drawWave(position);
};
$('#chars').onchange = e => { const id = e.target.dataset.c, name = e.target.value.trim(); if (!name) return renderRoles();
  const same = P.data.characters.find(c => c.id !== id && c.name === name);       // 같은 이름을 적으면 한 배역으로 합친다
  if (same && !confirm(`"${name}" 배역이 이미 있어요. 두 배역을 하나로 합칠까요?`)) return renderRoles();
  quiet(change(d => {
    if (!same) { d.characters.find(c => c.id === id).name = name; return; }
    for (const l of d.lines) if (l.characterId === id) l.characterId = same.id;
    d.characters = d.characters.filter(c => c.id !== id);
  })); };
$('#lines').onclick = async e => {
  const el = e.target.closest('.line'); if (!el || run?.rec || current) return; const i = +el.dataset.i, t = e.target.dataset.t;
  await select(i); if (!t) return;
  const id = line().id; if (line().selectedTake !== t) await quiet(change(d => { d.lines.find(l => l.id === id).selectedTake = t; }));
  syncButtons(); hearMine();
};
addEventListener('keydown', e => {
  if (!P || e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.target.closest('textarea,select,input:not([type=range]):not([type=checkbox])')) return;
  const f = { ArrowLeft: () => move(-1), ArrowRight: () => move(1), KeyR: record, KeyW: hearMine, KeyQ: hearOrig, KeyE: compare, Space: () => run?.rec ? null : run || cmp ? stopRun() : watch('dub'), Escape: () => { if (run?.rec) toast('녹음을 취소했어요'); stopRun(true); } }[e.code];
  if (!f) return; e.preventDefault(); if (run?.rec && !['KeyR', 'Escape'].includes(e.code)) return; f();
});
addEventListener('beforeunload', e => { if (run?.rec || current || exporting || $('#saveState').textContent === '저장 중…') e.preventDefault(); });
addEventListener('resize', () => drawWave(position));

(async () => {
  for (const k of ['bgVol', 'vocVol', 'guideVol', 'takeVol', 'preroll']) $('#' + k).value = cfg[k];
  $('#subOn').checked = cfg.subOn; $('#autoHear').checked = cfg.autoHear; $('#loopAB').checked = cfg.loopAB; $('#pitchOn').checked = cfg.pitchOn;
  $('#empty').innerHTML = 'PC에서 처리한 영상이 든 폴더를 열어주세요.<br>더빙영상 폴더나 그 안의 프로젝트 폴더를 고르면 돼요.';
  initMic(); syncButtons(); navigator.storage?.persist?.();
  rootDir = await box.tx('kv', 'readonly', s => s.get('root')).catch(() => null);
  if (!rootDir) return;
  if (await rootDir.queryPermission({ mode: 'readwrite' }) === 'granted') openRoot(rootDir).catch(() => {});
  else $('#folder').textContent = `"${rootDir.name}" 폴더 다시 열기`;
})();
