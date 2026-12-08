#!/bin/bash
# Builds the panel's preview engine (workflow/engine/ta-engine.js) from the
# plugin's core. The result is kept in the repository, so only a change to the
# core or to engine.cpp needs this, and Emscripten (brew install emscripten).
set -euo pipefail
cd "$(dirname "$0")/../.."
command -v em++ >/dev/null || { echo "em++ not found: brew install emscripten" >&2; exit 1; }
em++ -std=c++17 -O3 -msimd128 -fexceptions -Isrc -Iexternal/stb \
  src/segmentation.cpp src/animator.cpp src/compositor.cpp src/diagnostics.cpp src/text_engine.cpp src/title.cpp \
  tools/engine/engine.cpp -o workflow/engine/ta-engine.js -lnodefs.js \
  -sMODULARIZE -sEXPORT_NAME=TextAnimatorEngine -sSINGLE_FILE -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=64MB \
  -sSTACK_SIZE=1MB -sFORCE_FILESYSTEM -sENVIRONMENT=web,node \
  -sEXPORTED_RUNTIME_METHODS=ccall,FS,NODEFS,HEAPU8,HEAP32,HEAPF32
# What it was built from, for check_panel.py.
python3 tools/engine/stamp.py > workflow/engine/built-from.txt
ls -la workflow/engine
