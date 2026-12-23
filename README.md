# 더빙 녹음 테스트 (1단계)

마이크 녹음, 싱크 보정, MP3 변환을 실제 장비에서 확인하는 페이지.

- `index.html`: 완성 파일. 이것만 있으면 돌아간다. 직접 고치지 않는다.
- `src/`: 원본 코드. 고친 뒤 `node build.mjs`를 실행하면 `index.html`이 다시 만들어진다.
- `vendor/`: MP3 인코더 [wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders) 0.7.0 (MIT). 안에 든 LAME은 LGPL.

마이크는 HTTPS 또는 localhost에서만 쓸 수 있다. 영상과 녹음은 브라우저 안에만 있고 어디에도 올라가지 않는다.

테이크 위치: `videoStartMs - latencyOffsetMs - encoderDelayMs`
