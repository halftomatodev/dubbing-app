// 마이크 입력을 오디오 스레드에서 모아 보낸다. 시작 프레임을 지정해 오디오 시계 기준으로 정확히 자른다.
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.channel = 0;            // 0, 1, 또는 -1(둘 섞기)
    this.on = false;
    this.peaks = [0, 0]; this.peakFrames = 0; this.channels = 0;
    this.port.onmessage = ({ data: m }) => {
      if (m.type === 'channel') this.channel = m.channel;
      if (m.type === 'start') {
        this.on = true; this.id = m.id; this.from = m.frame; this.first = null; this.next = null;
        this.buf = new Float32Array(4800); this.n = 0;
      }
      if (m.type === 'stop' && this.on && m.id === this.id) this.finish();
    };
  }
  flush() {
    if (!this.n) return;
    const pcm = this.buf.slice(0, this.n); this.n = 0;
    this.port.postMessage({ type: 'pcm', id: this.id, pcm }, [pcm.buffer]);
  }
  finish() {
    this.on = false; this.flush();
    this.port.postMessage({ type: 'done', id: this.id, firstFrame: this.first });
  }
  push(v) {
    this.buf[this.n++] = v;
    if (this.n === this.buf.length) this.flush();
  }
  process(inputs) {
    const inp = inputs[0], len = inp.length ? inp[0].length : 128;
    for (let c = 0; c < 2 && c < inp.length; c++) {
      let p = this.peaks[c]; const d = inp[c];
      for (let i = 0; i < d.length; i++) { const a = Math.abs(d[i]); if (a > p) p = a; }
      this.peaks[c] = p;
    }
    this.channels = inp.length;
    this.peakFrames += len;
    if (this.peakFrames >= sampleRate / 20) {
      this.port.postMessage({ type: 'level', peaks: this.peaks, channels: this.channels });
      this.peaks = [0, 0]; this.peakFrames = 0;
    }
    if (this.on && currentFrame + len > this.from) {
      const s = Math.max(0, this.from - currentFrame);
      if (this.first === null) this.first = currentFrame + s;
      else if (currentFrame > this.next) {       // 오디오 스레드가 건너뛴 만큼 무음으로 채워 싱크를 지킨다
        const g = currentFrame - this.next;
        for (let i = 0; i < g; i++) this.push(0);
      }
      if (!inp.length) { for (let i = s; i < len; i++) this.push(0); }
      else {
        const a = inp[0], b = inp[1] || a;
        if (this.channel === -1) for (let i = s; i < len; i++) this.push((a[i] + b[i]) / 2);
        else { const d = this.channel === 1 ? b : a; for (let i = s; i < len; i++) this.push(d[i]); }
      }
      this.next = currentFrame + len;
    }
    return true;
  }
}
registerProcessor('recorder', Recorder);
