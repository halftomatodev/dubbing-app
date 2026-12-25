// src/ 와 vendor/ 를 합쳐 외부 파일이 필요 없는 index.html(더빙 연습)과 test.html(녹음 테스트)을 만든다.  실행: node build.mjs
import { readFileSync as read, writeFileSync } from 'node:fs';
const f = p => new URL(p, import.meta.url);
const parts = {
  STYLE: read(f('src/style.css'), 'utf8'),
  RECORDER: read(f('src/recorder.worklet.js'), 'utf8'),
  ENCODER: read(f('vendor/WasmMediaEncoder.min.js'), 'utf8') + '\n' + read(f('src/mp3.worker.js'), 'utf8'),
  MP3WASM: read(f('vendor/mp3.wasm')).toString('base64'),
  PSTYLE: read(f('src/practice.css'), 'utf8'),
  CORE: read(f('src/core.js'), 'utf8'),
  PRACTICE: read(f('src/practice.js'), 'utf8'),
  COMPARE: read(f('src/compare.js'), 'utf8'),
  EXPORT: read(f('src/export.js'), 'utf8'),
  BUNNY: read(f('vendor/mediabunny.min.js'), 'utf8'),
  TEST: read(f('src/test.js'), 'utf8'),
};
for (const [k, v] of Object.entries(parts)) if (/<\/script/i.test(v)) throw Error(k + ' 안에 </script 가 있음');
for (const [src, out] of [['practice', 'index'], ['test', 'test']]) {
  const html = read(f(`src/${src}.html`), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, k) => {
    if (!(k in parts)) throw Error('모르는 조각: ' + k);
    return parts[k];
  });
  writeFileSync(f(`${out}.html`), html);
  console.log(out + '.html', (html.length / 1024).toFixed(0) + 'KB');
}
