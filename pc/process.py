"""더빙 연습용 영상 처리: 목소리 분리 → 대사 인식 → 같은 목소리끼리 묶기 → 연습용 영상 만들기.

사용: process.py [영상...]      영상을 안 주면 폴더 안에서 아직 처리하지 않은 영상을 모두 처리한다.
      --redo                    대사와 배역을 다시 만든다(녹음이 있으면 하지 않는다).
      --speakers N              목소리 수를 알 때 지정한다.
원본 영상은 읽기만 한다. 이미 있는 project.json(고친 대사, 녹음 정보)은 덮어쓰지 않는다.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import wave
from datetime import datetime
from pathlib import Path

import numpy as np

HOME = Path(os.environ.get('DUB_TOOLS', Path.home() / 'dub-tools'))
SPK_MODELS = [HOME / 'models' / n for n in ('wespeaker_en_voxceleb_resnet34_LM.onnx', '3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx')]
VIDEO_EXT = {'.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v'}
OUT_NAME = '프로젝트'
RATE = 48000


def run(cmd, **kw):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, **kw)
    if r.returncode:
        raise RuntimeError(r.stderr.decode('utf-8', 'replace').strip()[-800:])
    return r.stdout


def decode(path, rate, channels):
    raw = run(['ffmpeg', '-v', 'error', '-i', path, '-vn', '-ac', channels, '-ar', rate, '-f', 'f32le', '-'])
    return np.frombuffer(raw, np.float32).reshape(-1, channels).T.copy()


def save_wav(path, x):
    pcm = (np.clip(x, -1, 1).T * 32767).round().astype('<i2')
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(x.shape[0]); w.setsampwidth(2); w.setframerate(RATE); w.writeframes(pcm.tobytes())


def resample(x, a, b):
    raw = run(['ffmpeg', '-v', 'error', '-f', 'f32le', '-ar', a, '-ac', x.shape[0], '-i', '-', '-ar', b, '-f', 'f32le', '-'],
              input=x.T.astype(np.float32).tobytes())
    return np.frombuffer(raw, np.float32).reshape(-1, x.shape[0]).T.copy()


# ---------- 1. 목소리 분리 ----------
def separate(src):
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model
    dev = 'cuda' if torch.cuda.is_available() else 'cpu'
    model = get_model('htdemucs'); model.eval()
    mix = decode(src, model.samplerate, 2)
    t = torch.from_numpy(mix); ref = t.mean(0); mean, std = ref.mean(), ref.std() + 1e-8
    with torch.no_grad():
        out = apply_model(model, ((t - mean) / std)[None], device=dev, shifts=2, split=True, overlap=0.25)[0]
    vocals = (out[model.sources.index('vocals')] * std + mean).cpu().numpy()
    del model, out
    if dev == 'cuda':
        torch.cuda.empty_cache()
    return resample(vocals, 44100, RATE), resample(mix - vocals, 44100, RATE)


# ---------- 2. 대사 인식 ----------
def transcribe(vocals16):
    import torch
    lib = Path(torch.__file__).parent / 'lib'          # CUDA 라이브러리는 torch에 든 것을 같이 쓴다
    if hasattr(os, 'add_dll_directory'):
        os.add_dll_directory(str(lib))
    os.environ['PATH'] = str(lib) + os.pathsep + os.environ['PATH']
    from faster_whisper import WhisperModel

    def go(device, kind):
        m = WhisperModel('large-v3', device=device, compute_type=kind)
        # 침묵을 잘라내고 인식하면(vad_filter) 단어가 앞뒤 대사로 밀리므로 그대로 둔다.
        segs, _ = m.transcribe(vocals16, language='ko', beam_size=5, word_timestamps=True, condition_on_previous_text=False,
                               vad_filter=False, hallucination_silence_threshold=1.5)
        return [dict(s=w.start, e=w.end, t=w.word, p=w.probability) for g in segs for w in g.words]
    if torch.cuda.is_available():
        try:
            return go('cuda', 'int8_float16')
        except Exception as e:
            print('   GPU로 인식하지 못해 CPU로 다시 합니다(느림):', e)
    return go('cpu', 'int8')


# ---------- 3. 대사 나누기 ----------
class Level:
    """목소리 크기(10ms 단위). 대사 시작과 끝을 실제 소리에 맞출 때 쓴다."""
    def __init__(self, x16):
        n = len(x16) // 160
        self.db = 20 * np.log10(np.sqrt((x16[:n * 160].reshape(n, 160) ** 2).mean(1)) + 1e-7)
        self.on = self.db > max(-50, np.percentile(self.db, 95) - 32)

    def silences(self, shortest):
        """shortest초 이상 조용한 구간 목록 (시작, 끝)"""
        out, st = [], 0
        for i, on in enumerate([*self.on, True]):
            if on:
                if i - st >= shortest * 100:
                    out.append((st / 100, i / 100))
                st = i + 1
        return out

    def fit(self, a, b, lo, hi):
        """대사 a~b를 소리가 나는 범위에 맞춘다. lo~hi 밖으로는 나가지 않는다."""
        i, j = int(a * 100), min(int(b * 100), len(self.on) - 1)
        while i < j and not self.on[i]:
            i += 1
        while i > int(lo * 100) and self.on[i - 1]:
            i -= 1
        while j > i and not self.on[j]:
            j -= 1
        while j < min(int(hi * 100), len(self.on)) - 1 and self.on[j + 1]:
            j += 1
        return i / 100, (j + 1) / 100


def split_lines(words, level):
    # 인식기는 침묵 옆의 단어를 침묵까지 늘려 잡는다. 앞뒤 중 실제로 소리가 나는 쪽에 붙인다.
    words = [dict(w) for w in words]
    for a, b in level.silences(0.3):
        for w in words:
            if min(w['e'], b) - max(w['s'], a) < 0.8 * (b - a):
                continue
            before = level.on[int(w['s'] * 100):int(a * 100)].sum()
            after = level.on[int(b * 100):int(w['e'] * 100) + 1].sum()
            if before > after + 10:
                w['e'] = max(w['s'] + 0.02, a)
            else:
                w['s'] = min(b, w['e'] - 0.02)
    # 단어 시각은 0.5초쯤 틀릴 수 있어서, 침묵마다 가장 가까운 단어 사이를 찾아 끊는다.
    cuts = set()
    for a, b in level.silences(0.08):
        best = None
        for i in range(len(words) - 1):
            x, y = sorted((words[i]['e'], words[i + 1]['s']))
            far = max(0, a - y, x - b)
            if far > 0.8:
                continue
            ended = bool(re.search(r'[.?!…]$', words[i]['t'].strip()))
            if b - a < 0.7 and not (ended and far < 0.25):       # 짧은 침묵에서는 문장이 끝났을 때만 끊는다
                continue
            cost = far - (0.15 if ended else 0) + abs((x + y) / 2 - (a + b) / 2) * 0.1
            if best is None or cost < best[0]:
                best = (cost, i)
        if best:
            cuts.add(best[1])
    groups, st = [], 0
    for i in range(len(words)):
        if i in cuts or i == len(words) - 1:
            groups.append(words[st:i + 1]); st = i + 1
    lines = []
    for g in groups:
        text = re.sub(r'\s+', ' ', ''.join(w['t'] for w in g)).strip()
        if text:
            lines.append(dict(s=g[0]['s'], e=g[-1]['e'], text=text, p=float(np.mean([w['p'] for w in g]))))
    for i, l in enumerate(lines):
        lo = max(l['s'] - 0.4, lines[i - 1]['e'] if i else 0)
        hi = min(l['e'] + 0.6, lines[i + 1]['s'] if i + 1 < len(lines) else 1e9)
        l['s'], l['e'] = level.fit(l['s'], l['e'], lo, hi)
    return [l for l in lines if l['e'] - l['s'] >= 0.1]


# ---------- 4. 같은 목소리끼리 묶기 ----------
def voice_similarity(lines, x16):
    """대사끼리 목소리가 얼마나 비슷한지. 성격이 다른 두 모델의 평균을 쓴다."""
    import sherpa_onnx
    total = 0
    for model in SPK_MODELS:
        ex = sherpa_onnx.SpeakerEmbeddingExtractor(sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(model), num_threads=4))
        out = []
        for l in lines:
            c = x16[int(l['s'] * 16000):int(l['e'] * 16000)]
            if len(c) < 16000:
                c = np.tile(c, 16000 // max(1, len(c)) + 1)
            st = ex.create_stream(); st.accept_waveform(16000, c); st.input_finished()
            v = np.array(ex.compute(st), np.float32); out.append(v / (np.linalg.norm(v) + 1e-9))
        out = np.array(out); total = total + out @ out.T
    return total / len(SPK_MODELS)


def cluster(lines, sim, count=None, threshold=0.41, log=None):
    """긴 대사끼리 먼저 묶고(평균 유사도 기준), 짧은 대사는 가장 비슷한 묶음에 넣는다."""
    dur = np.array([l['e'] - l['s'] for l in lines])
    core = [i for i in range(len(lines)) if dur[i] >= 1.2] or list(range(len(lines)))
    groups = [[i] for i in core]
    while len(groups) > 1:
        s, a, b = max((sim[np.ix_(groups[a], groups[b])].mean(), a, b) for a in range(len(groups)) for b in range(a + 1, len(groups)))
        if (len(groups) <= count) if count else s < threshold:
            break
        if log is not None:
            log.append((round(float(s), 3), [i + 1 for i in groups[a]], [i + 1 for i in groups[b]]))
        groups[a] += groups.pop(b)
    score = np.array([[np.average([sim[i, j] for j in g if j != i] or [0], weights=[dur[j] for j in g if j != i] or None) for g in groups] for i in range(len(lines))])
    who = score.argmax(1)
    for k, g in enumerate(groups):
        who[g] = k
    order = list(dict.fromkeys(who.tolist()))
    for i, l in enumerate(lines):
        s = np.sort(score[i])[::-1]
        l['who'] = order.index(who[i])
        l['sure'] = bool(dur[i] >= 1.0 and (len(s) < 2 or s[0] - s[1] > 0.1))
    return len(order)


# ---------- 5. 연습용 영상 ----------
def make_video(src, background, dst):
    info = json.loads(run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,height,pix_fmt', '-of', 'json', src]))['streams'][0]
    if info['codec_name'] == 'h264' and info['height'] <= 720 and info['pix_fmt'] == 'yuv420p':
        v = ['-c:v', 'copy']                           # 이미 알맞은 형식이면 화질 손실 없이 복사
    else:
        v = ['-vf', "scale=-2:'min(720,ih)'", '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p']
    run(['ffmpeg', '-v', 'error', '-y', '-i', src, '-i', background, '-map', '0:v:0', '-map', '1:a:0', *v, '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', dst])


def write_json(path, data):
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    os.replace(tmp, path)


def process(src, out_root, redo, speakers):
    out = out_root / src.stem
    pj = out / 'project.json'
    old = json.loads(pj.read_text('utf-8')) if pj.exists() else None
    has_takes = bool(old and any(l.get('takes') for l in old['lines']))
    if redo and has_takes:
        print('   녹음이 있는 프로젝트라 대사와 배역은 그대로 둡니다.'); redo = False
    out.mkdir(parents=True, exist_ok=True); (out / 'takes').mkdir(exist_ok=True); (out / 'exports').mkdir(exist_ok=True)
    t0 = time.time()

    def step(n, msg):
        print(f'   [{n}/4] {msg} ({time.time() - t0:.0f}초)', flush=True)
    voc, bg = out / 'vocals.wav', out / 'background.wav'
    if not (voc.exists() and bg.exists()):
        step(1, '목소리와 배경음 나누는 중')
        v, b = separate(src)
        for p, x in ((voc, v), (bg, b)):
            save_wav(p.with_suffix('.part'), x); os.replace(p.with_suffix('.part'), p)
    if not (out / 'video.mp4').exists():
        step(2, '연습용 영상 만드는 중')
        make_video(src, bg, out / 'video.part.mp4'); os.replace(out / 'video.part.mp4', out / 'video.mp4')
    if old and not redo:
        print('   대사와 배역은 전에 만든 것을 그대로 씁니다.'); return
    x16 = decode(voc, 16000, 1)[0]
    step(3, '대사 받아쓰는 중')
    words = transcribe(x16)
    lines = split_lines(words, Level(x16))
    if not lines:
        raise RuntimeError('대사를 찾지 못했습니다.')
    step(4, '같은 목소리끼리 묶는 중')
    n = cluster(lines, voice_similarity(lines, x16), speakers)
    if old:
        shutil.copy2(pj, out / f'project.{datetime.now():%Y%m%d-%H%M%S}.bak.json')
    with wave.open(str(bg)) as w:
        dur = round(w.getnframes() / w.getframerate() * 1000)
    write_json(pj, dict(version=1, id=src.stem, title=src.stem, source=src.name, durationMs=dur,
                        characters=[dict(id=f'c{i + 1}', name=f'인물 {i + 1}') for i in range(n)],
                        lines=[dict(id=f'L{i + 1:03d}', startMs=round(l['s'] * 1000), endMs=round(l['e'] * 1000), characterId=f"c{l['who'] + 1}",
                                    text=l['text'], check=not l['sure'] or l['p'] < 0.6, selectedTake=None, takes=[]) for i, l in enumerate(lines)]))
    print(f'   완료: 대사 {len(lines)}개, 목소리 {n}명, {time.time() - t0:.0f}초 걸림')


def main():
    ap = argparse.ArgumentParser(); ap.add_argument('videos', nargs='*'); ap.add_argument('--folder')
    ap.add_argument('--redo', action='store_true'); ap.add_argument('--speakers', type=int)
    a = ap.parse_args()
    folder = Path(a.folder) if a.folder else None
    if a.videos:
        videos = [Path(v) for v in a.videos]
    elif folder:
        videos = sorted(p for p in folder.iterdir() if p.suffix.lower() in VIDEO_EXT and (a.redo or not (folder / OUT_NAME / p.stem / 'project.json').exists()))
    else:
        ap.error('영상이나 --folder가 필요합니다.')
    if not videos:
        print('새로 처리할 영상이 없습니다.'); return 0
    bad = 0
    for i, v in enumerate(videos, 1):
        print(f'\n({i}/{len(videos)}) {v.name}', flush=True)
        try:
            process(v.resolve(strict=True), (folder or v.resolve().parent) / OUT_NAME, a.redo, a.speakers)
        except Exception as e:
            bad += 1; print('   실패:', e)
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
