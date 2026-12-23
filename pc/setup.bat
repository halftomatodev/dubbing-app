@echo off
rem Installs the tools used by process.py into %USERPROFILE%\dub-tools (outside Dropbox)
set "T=%USERPROFILE%\dub-tools"
set "PY=%T%\venv\Scripts\python.exe"
set "URL=https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models"
if not exist "%PY%" py -3.12 -m venv "%T%\venv"
if not exist "%PY%" (
  echo Python 3.12 is required: https://www.python.org/downloads/
  exit /b 1
)
"%PY%" -m pip install torch==2.11.0 --index-url https://download.pytorch.org/whl/cu128 || exit /b 1
"%PY%" -m pip install demucs==4.1.0 faster-whisper==1.2.1 sherpa-onnx==2.0.4 || exit /b 1
if not exist "%T%\models" mkdir "%T%\models"
for %%M in (wespeaker_en_voxceleb_resnet34_LM.onnx 3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx) do (
  if not exist "%T%\models\%%M" curl -fL -o "%T%\models\%%M" "%URL%/%%M" || exit /b 1
)
echo ok> "%T%\ready.txt"
