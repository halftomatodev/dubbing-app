// 원본과 내 녹음 비교: 번갈아 듣기, 억양 곡선, 음량 차이
'use strict';
Object.assign(cfg, { loopAB: false, pitchOn: true, ...cfg });

/* ---------- 번갈아 듣기 ---------- */
let cmp = null;           // 번갈아 듣는 중이면 { line, i }. i가 짝수면 원본, 홀수면 내 녹음
async function compare() {
  if (run?.rec || current || exporting) return;
  if (cmp) return stopRun();
  const l = line(); if (!l) return;
  if (!picked(l)) return toast('이 대사는 아직 녹음이 없어요');
  await stopRun(); if (starting) return;
  cmp = { line: l, i: 0 }; cmpStep(cmp);
}
async function cmpStep(c) {
  await play({ kind: c.i % 2 ? 'dub' : 'orig', ...span(c.line, 0.3, 0.4), cmp: c });
  if (cmp === c && !run) { cmp = null; syncButtons(); }                 // 재생을 시작하지 못함
  else if (cmp !== c && run?.cmp === c) stopRun();                      // 준비하는 사이에 멈춤을 누름
}
// 한쪽 재생이 끝까지 갔을 때 다음 쪽으로 넘어간다.
async function cmpNext(c) {
  await stopRun(false, true); if (cmp !== c) return;
  if (++c.i % 2 === 0 && !cfg.loopAB) { cmp = null; return syncButtons(); }
  cmpStep(c);
}

/* ---------- 소리 분석 ---------- */
const DEC = 4, AR = RATE / DEC, HOP = AR / 100, WIN = 480, LAG0 = Math.floor(AR / 600), LAG1 = Math.ceil(AR / 65);   // 65~600Hz, 10ms 간격
// buf의 from초부터 to초까지. 반환: { f0: 10ms마다 Hz(무성음은 0), db: 말하는 부분의 평균 크기 }. 도중에 필요 없어지면 null.
async function analyze(buf, from, to, alive) {
  const n = Math.max(0, Math.floor((to - from) * AR)), x = new Float32Array(n), s0 = Math.round(from * RATE), ch = [];
  for (let c = 0; c < buf.numberOfChannels; c++) ch.push(buf.getChannelData(c));
  for (let i = 0; i < n; i++) { let v = 0; for (const d of ch) for (let k = 0; k < DEC; k++) v += d[s0 + i * DEC + k] || 0; x[i] = v / (DEC * ch.length); }
  const frames = Math.max(0, Math.floor((n - WIN - LAG1) / HOP)), pow = new Float32Array(frames), f0 = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {                                    // 크기는 줄이지 않은 소리로, 채널별 평균
    const a = s0 + f * HOP * DEC, len = WIN * DEC; let e = 0;
    for (const d of ch) for (let i = Math.max(0, a), z = Math.min(d.length, a + len); i < z; i++) e += d[i] * d[i];
    pow[f] = e / len / ch.length;
  }
  const top = pow.reduce((a, b) => Math.max(a, b), 0); if (top < 1e-8) return { f0, db: null };
  let sum = 0, count = 0; for (const p of pow) if (p > top * 1e-3) { sum += p; count++; }
  const nc = new Float32Array(LAG1 + 2);
  for (let f = 0; f < frames; f++) {
    if (f % 40 === 39) { await wait(0); if (!alive()) return null; }
    if (pow[f] < top * 3e-4) continue;
    const o = f * HOP; let e0 = 0, e1 = 0, best = 0;
    for (let i = 0; i < WIN; i++) { e0 += x[o + i] ** 2; e1 += x[o + LAG0 - 1 + i] ** 2; }
    for (let l = LAG0 - 1; l <= LAG1; l++) {
      let c = 0; for (let i = 0; i < WIN; i++) c += x[o + i] * x[o + i + l];
      nc[l] = c / Math.sqrt(e0 * e1 + 1e-20); if (l >= LAG0 && nc[l] > best) best = nc[l];
      e1 += x[o + l + WIN] ** 2 - x[o + l] ** 2;
    }
    if (best < 0.6) continue;
    for (let l = LAG0; l < LAG1; l++) if (nc[l] >= best * 0.9 && nc[l] >= nc[l - 1] && nc[l] >= nc[l + 1]) {   // 옥타브를 틀리지 않게 가장 짧은 주기를 고른다
      const d = nc[l - 1] - 2 * nc[l] + nc[l + 1]; f0[f] = AR / (l + (d ? (nc[l - 1] - nc[l + 1]) / 2 / d : 0)); break;
    }
  }
  // 앞뒤 5칸의 가운데 값으로 튀는 점을 없애고, 혼자 떨어진 점은 버린다.
  const out = f0.map((v, i) => { const w = [...f0.subarray(Math.max(0, i - 2), i + 3)].filter(Boolean); return v && w.length >= 3 ? median(w) : 0; });
  return { f0: out, db: 10 * Math.log10(sum / count) };
}
const middle = f0 => { const v = [...f0].filter(Boolean); return v.length >= 8 ? median(v) : 0; };

/* ---------- 억양과 음량 그림 ---------- */
const analysis = new Map();       // 분석 결과 보관
let pitchKey = '', pitchImg = null, pitchJob = 0;
const gainDb = v => 20 * Math.log10(Math.max(v, 1e-4));
function resetPitch() { pitchKey = ''; pitchImg = null; pitchJob++; $('#cmpInfo').textContent = ''; }
function drawPitch(t) {
  const c = $('#pitch'), l = line(); c.hidden = !cfg.pitchOn; if (!l || !cfg.pitchOn || !c.clientWidth) return;
  const w = c.clientWidth, h = 64, { a, b } = view(l), take = picked(l);
  const key = [P.dir.name, l.id, l.startMs, l.endMs, w, take?.file, take?.latencyOffsetMs, cfg.takeVol, cfg.vocVol].join();
  // 녹음 중이거나 이어 보는 중에는 계산하지 않고 멈춘 뒤에 그린다.
  if (key !== pitchKey && !run?.rec && !(run && !run.target)) { pitchKey = key; pitchImg = null; makePitch(l, take, a, b, w, h, ++pitchJob); }
  if (c.width !== w) c.width = w;
  const g = c.getContext('2d'); g.clearRect(0, 0, w, h);
  if (pitchImg && key === pitchKey) g.drawImage(pitchImg, 0, 0);
  g.font = '11px sans-serif'; g.fillStyle = '#a3aab4'; g.fillText('억양', 6, 13);
  if (t >= a && t <= b) { g.fillStyle = '#fff'; g.fillRect((t - a) / (b - a) * w, 0, 1.5, h); }
}
async function makePitch(l, take, a, b, w, h, job) {
  const proj = P, alive = () => job === pitchJob && P === proj, info = $('#cmpInfo'); info.textContent = '';
  const once = async (key, buf, from) => { if (!analysis.has(key)) { const r = await analyze(buf, from, from + b - a, alive); if (!r) return null; analysis.set(key, r); if (analysis.size > 60) analysis.delete(analysis.keys().next().value); } return analysis.get(key); };
  try {
    await wait(60); if (!alive()) return;                               // 대사를 빨리 넘길 때는 계산하지 않는다
    const id = [proj.dir.name, a, b].join();
    const o = await once('o' + id, proj.voc, a); if (!o || !alive()) return;
    let m = null;
    if (take) { const tb = await takeBuffer(take); if (!alive()) return; m = await once('m' + id + take.file + take.latencyOffsetMs, tb.buf, a - takeAt(take, tb.exact)); if (!m || !alive()) return; }
    const mo = middle(o.f0), mm = m ? middle(m.f0) : 0, img = new OffscreenCanvas(w, h), g = img.getContext('2d');
    // 두 사람의 목소리 높이가 달라도 억양 모양을 견줄 수 있게, 각자의 가운데 높이를 같은 선에 놓는다.
    const semi = (f0, mid) => mid ? Array.from(f0, v => v ? 12 * Math.log2(v / mid) : null) : [];
    const so = semi(o.f0, mo), sm = semi(m?.f0 || [], mm), range = clamp(Math.max(4, ...[...so, ...sm].filter(v => v !== null).map(Math.abs)), 4, 14);
    const x = s => (s - a) / (b - a) * w;
    g.fillStyle = '#1a1f27'; g.fillRect(x(l.startMs / 1000), 0, x(l.endMs / 1000) - x(l.startMs / 1000), h);
    g.fillStyle = '#2d323b'; g.fillRect(0, h / 2, w, 1);
    const curve = (s, col, width) => { g.strokeStyle = col; g.lineWidth = width; g.lineCap = g.lineJoin = 'round'; g.beginPath(); let on = false;
      s.forEach((v, i) => { if (v === null) { on = false; return; } const px = x(a + (i * HOP + WIN / 2) / AR), py = h / 2 - clamp(v / range, -1, 1) * (h / 2 - 4); on ? g.lineTo(px, py) : g.moveTo(px, py); on = true; }); g.stroke(); };
    curve(so, '#a3aab4', 4); curve(sm, color(l), 2);
    pitchImg = img; drawPitch(position);
    if (!m) return;
    const parts = [];
    if (o.db !== null && m.db !== null) { const d = Math.round(m.db + gainDb(cfg.takeVol) - o.db - gainDb(cfg.vocVol)); parts.push(Math.abs(d) < 2 ? '음량이 비슷해요' : `내 소리가 ${Math.abs(d)} dB ${d > 0 ? '커요' : '작아요'}`); }
    if (mo && mm) { const d = 12 * Math.log2(mm / mo); parts.push(Math.abs(d) < 1 ? '목소리 높이가 비슷해요' : `목소리가 ${Math.abs(d).toFixed(0)}반음 ${d > 0 ? '높아요' : '낮아요'}`); }
    info.textContent = parts.join(' · ');
  } catch { if (alive()) info.textContent = ''; }
}
