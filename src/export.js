// MP4 내보내기: 화면은 다시 압축하지 않고 옮기고, 이어 보기와 같은 소리를 새로 섞어 넣는다.
'use strict';
let exporting = null;     // 내보내는 중이면 { cancel }
const loadBunny = () => window.Mediabunny || new Promise((ok, no) => {
  const s = document.createElement('script'); s.src = URL.createObjectURL(new Blob([$('#bunnySrc').textContent + '\nwindow.Mediabunny = Mediabunny;'], { type: 'text/javascript' }));
  s.onload = () => ok(window.Mediabunny); s.onerror = () => no(Error('MP4 도구를 불러오지 못했어요')); document.head.append(s);
});
const AAC = { codec: 'aac', bitrate: 192000 };
// AAC 앞에 붙는 무음 길이(초). 컴퓨터마다 달라서 딱 소리 하나로 직접 잰다.
let aacDelay;
function measureAac(M) {
  return aacDelay ||= (async () => {
    const target = new M.BufferTarget(), out = new M.Output({ format: new M.Mp4OutputFormat(), target }), src = new M.AudioBufferSource(AAC);
    out.addAudioTrack(src); await out.start();
    const b = new AudioBuffer({ length: RATE, numberOfChannels: 2, sampleRate: RATE }), pos = RATE / 2;
    for (const c of [0, 1]) b.getChannelData(c)[pos] = 0.9;
    await src.add(b); await out.finalize();
    const d = (await new OfflineAudioContext(1, 1, RATE).decodeAudioData(target.buffer)).getChannelData(0);
    let at = 0; for (let i = 1; i < d.length; i++) if (Math.abs(d[i]) > Math.abs(d[at])) at = i;
    const delay = (at - pos) / RATE; if (Math.abs(delay) > 0.2) throw Error('소리 압축기의 지연을 잴 수 없어요');
    return delay;
  })().catch(e => { aacDelay = null; throw e; });
}
// 소리를 나눠 섞는 경계. 원본 목소리 음량이 바뀌는 순간은 피한다.
function chunkEdges(dur, cuts, size = 5) {
  const marks = cuts.flatMap(c => [c[0], c[1]]), out = [0];
  for (let t = size; t < dur - 1; t = Math.round(t) + size) { while (marks.some(m => Math.abs(m - t) < 0.03)) t += 0.05; out.push(Math.round(t * RATE) / RATE); }
  return [...out, Math.floor(dur * RATE) / RATE];
}
// shift: 압축 지연만큼 소리를 당기는 양
async function mixChunk(proj, set, vol, from, to, shift) {
  const len = Math.round((to - from) * RATE), off = new OfflineAudioContext(2, len, RATE), g = v => { const n = off.createGain(); n.gain.value = v; n.connect(off.destination); return n; };
  schedule({ proj, ...set, t0: 0, from: from + shift, bg: g(vol.bgVol), voc: g(vol.vocVol), take: g(vol.takeVol), base: vol.vocVol, c: off, until: to + shift });
  return off.startRendering();
}
async function exportMp4() {
  if (exporting) { exporting.cancel = true; return; }
  if (!P || run || starting || current) return;
  if (!P.data.lines.some(picked)) return toast('아직 녹음한 대사가 없어요');
  const job = exporting = { cancel: false }, proj = P, vol = { bgVol: cfg.bgVol, vocVol: cfg.vocVol, takeVol: cfg.takeVol };
  const check = () => { if (job.cancel) throw Object.assign(Error('취소'), { cancelled: true }); };
  const progress = p => { $('#export').textContent = `취소 (MP4 만드는 중 ${Math.round(p * 100)}%)`; };
  let out, file, input, name, dir, made = false;
  progress(0); $('#outLink').hidden = true; syncButtons();
  try {
    let ok = false; try { ok = (await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: RATE, numberOfChannels: 2, bitrate: AAC.bitrate })).supported; } catch { /* WebCodecs 없음 */ }
    if (!ok) throw Error('이 브라우저는 MP4용 소리 압축(AAC)을 지원하지 않아요');
    await saving;
    const lines = proj.data.lines, set = await gather(proj, l => picked(l));
    if (set.missing) throw Error(`녹음 파일 ${set.missing}개를 찾지 못했어요. 드롭박스 동기화가 끝났는지 확인하세요`);
    const M = await loadBunny(), shift = await measureAac(M), edges = chunkEdges(proj.dur, set.cuts.map(([a, b, k]) => [a - shift, b - shift, k])); check();
    // 1) 소리가 넘치는지 먼저 확인
    let peak = 0;
    for (let i = 1; i < edges.length; i++) {
      const b = await mixChunk(proj, set, vol, edges[i - 1], edges[i], shift);
      for (const c of [0, 1]) for (const v of b.getChannelData(c)) if (v > peak) peak = v; else if (-v > peak) peak = -v;
      progress(i / edges.length * 0.3); check();
    }
    const scale = peak > 0.97 ? 0.97 / peak : 1;
    // 2) 화면 옮기기 + 소리 압축
    input = new M.Input({ source: new M.BlobSource(await (await proj.dir.getFileHandle('video.mp4')).getFile()), formats: M.ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack(), codec = await track.getCodec(), config = await track.getDecoderConfig(), size = (await (await proj.dir.getFileHandle('video.mp4')).getFile()).size;
    dir = await proj.dir.getDirectoryHandle('exports', { create: true });
    const d = new Date(), two = n => String(n).padStart(2, '0'), stem = `${proj.dir.name}_더빙_${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}`;
    for (let n = 1; ; n++) { name = stem + (n > 1 ? `_${n}` : '') + '.mp4'; if (!await exists(dir, name)) break; }
    const handle = await dir.getFileHandle(name, { create: true }); made = true;
    file = await handle.createWritable();
    // 휴대폰에서 바로 재생되게 정보를 앞에 둔다. 아주 큰 영상은 메모리를 아끼려고 뒤에 둔다.
    out = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: size < 4e8 ? 'in-memory' : false }), target: new M.StreamTarget(new WritableStream({ write: c => file.write(c) }), { chunked: true }) });
    const vs = new M.EncodedVideoPacketSource(codec), as = new M.AudioBufferSource(AAC);
    out.addVideoTrack(vs, { rotation: await track.getRotation() }); out.addAudioTrack(as); await out.start();
    const packets = new M.EncodedPacketSink(track).packets(); let next = await packets.next(), first = true;
    for (let i = 1; i < edges.length; i++) {
      const b = await mixChunk(proj, set, vol, edges[i - 1], edges[i], shift);
      if (scale < 1) for (const c of [0, 1]) { const x = b.getChannelData(c); for (let k = 0; k < x.length; k++) x[k] *= scale; }
      await as.add(b);
      while (!next.done && (next.value.timestamp < edges[i] || i === edges.length - 1)) { await vs.add(next.value, first ? { decoderConfig: config } : undefined); first = false; next = await packets.next(); }
      progress(0.3 + i / edges.length * 0.65); check();
    }
    await out.finalize(); out = null; await file.close(); file = null; made = false;
    const done = lines.filter(picked).length, link = $('#outLink'), blob = await handle.getFile();
    if (link.href) URL.revokeObjectURL(link.href); link.href = URL.createObjectURL(blob); link.title = name; link.hidden = false;
    toast(`exports 폴더에 저장했어요. 내 녹음 ${done}개를 넣었고, ${done < lines.length ? `녹음이 없는 ${lines.length - done}개는 원본 목소리예요` : '모든 대사가 내 목소리예요'}`, 10000);
  } catch (e) {
    await out?.cancel().catch(() => {}); await file?.abort().catch(() => {});
    if (made) await dir.removeEntry(name).catch(() => {});              // 방금 만든 빈 파일만 지운다
    toast(e.cancelled ? '내보내기를 취소했어요' : 'MP4로 내보내지 못했어요: ' + e.message, 10000);
  } finally { input?.dispose?.(); exporting = null; $('#export').textContent = 'MP4로 내보내기'; syncButtons(); }
}
