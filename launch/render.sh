#!/usr/bin/env bash
# Keep Tern's fixture, media and optional downloaded observations out of the source tree.
set -euo pipefail
umask 077
src=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$src")
mkdir -p "$root/outputs/transit"
cd "$root/outputs/transit"
mkdir -p home/.omp/agent/swarm render

case ${1:-} in
  --proof)
    export UV_CACHE_DIR=$PWD/uv-cache UV_PYTHON_INSTALL_DIR=$PWD/python
    mkdir -p raw
    while read -r path; do
      dest=raw/${path##*/}
      if [[ ! -s $dest ]]; then
        curl -fsS "https://stpubdata.s3.amazonaws.com/$path" -o "$dest.part"
        mv "$dest.part" "$dest"
      fi
    done < "$src/kepler-paths.txt"
    sha256sum -c "$src/raw.sha256"
    if [[ ! -e .venv/bin/python ]]; then uv venv .venv; fi
    uv pip install --python .venv/bin/python -r "$src/requirements.txt"
    .venv/bin/python "$src/transit.py" fit
    export TRANSIT_PROOF=1
    ;;
  --replay|--sheet|--preview|'') ;;
  *) echo "Usage: $0 [--replay | --sheet | --preview | --proof]" >&2; exit 2 ;;
esac
bun "$src/replay.ts"
if [[ ${1:-} == --replay || ${1:-} == --proof ]]; then exit; fi

tern=${TERN_REAL_BIN:-$(command -v tern)}
mkdir -p app/tern/goldens/fixtures app/tern-plugins/fixtures config runtime state data cache art
fixture=app/tern-plugins/fixtures/swarm
if [[ ! -e $fixture ]]; then ln -s "$root/tern" "$fixture"; fi
[[ $fixture -ef $root/tern ]] || { echo 'Wrong Swarm board fixture' >&2; exit 1; }
# Tern resolves artwork relative to the timeline file.
cp "$src/signal.lua" .
python3 -B "$src/plates.py"
export HOME=$PWD/home USER=demo LOGNAME=demo HOSTNAME=demo TERM=xterm-256color LC_ALL=C.UTF-8
export TERN_CONFIG_DIR=$PWD/config TERN_DAEMON_SOCKET=$PWD/sandbox.sock STENCIL_FIXTURE_ROOT=$PWD/app/tern
export XDG_STATE_HOME=$PWD/state XDG_DATA_HOME=$PWD/data XDG_CACHE_HOME=$PWD/cache XDG_RUNTIME_DIR=$PWD/runtime OPENBLAS_NUM_THREADS=1
film=("$tern" film signal.lua --data film.json --cache cache/signal --mute --fresh)
case ${1:-} in
  --sheet) "${film[@]}" --draft --sheet "${BEATS:-2,10,22,30,36,45,51,54,66,78,85,94,102,108,116}" --out render/sheet.png ;;
  --preview) "${film[@]}" --draft --out render/draft.mp4 ;;
  '')
    python3 "$src/score.py"
    "${film[@]}" --out render/picture.mp4
    ffmpeg -loglevel error -nostdin -y -i render/picture.mp4 -i score.wav -map 0:v:0 -map 1:a:0 \
      -c:v copy -c:a aac -b:a 320k -movflags +faststart -map_metadata -1 -t 60 render/Boundless-Swarm-Transit-v3.mp4
    ;;
esac
