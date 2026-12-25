# 더빙 연습

영상에서 원래 목소리를 빼고 대사별로 내 목소리를 녹음하는 개인용 연습 앱.

- `index.html`: 더빙 연습 화면. PC에서 처리한 프로젝트 폴더를 열어 대사별로 녹음하고 듣는다.
- `test.html`: 녹음 테스트 화면. 마이크, 싱크 보정, MP3 변환을 확인한다.
- `src/`: 두 화면의 원본 코드. 고친 뒤 `node build.mjs`를 실행하면 위 두 파일이 다시 만들어진다. 직접 고치지 않는다.
- `pc/`: 영상 처리 스크립트. 목소리 분리(Demucs), 대사 인식(faster-whisper), 같은 목소리 묶기(sherpa-onnx). `setup.bat`으로 `%USERPROFILE%\dub-tools`에 설치한다. ffmpeg가 필요하다.
- `vendor/`: MP3 인코더 [wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders) 0.7.0 (MIT). 안에 든 LAME은 LGPL. MP4 도구 [mediabunny](https://github.com/Vanilagy/mediabunny) 1.66.8 (MPL-2.0, 고치지 않은 배포본).

마이크와 폴더 열기는 HTTPS 또는 localhost의 데스크톱 크롬에서만 쓸 수 있다. 영상과 녹음은 고른 폴더와 브라우저 안에만 있고 인터넷에 올라가지 않는다.

MP4 내보내기는 `video.mp4`의 화면을 그대로 옮기고 소리만 섞어 프로젝트의 `exports/`에 저장한다. AAC 압축 지연은 그 자리에서 재서 보정한다.

테이크 위치: `videoStartMs - latencyOffsetMs - encoderDelayMs`
