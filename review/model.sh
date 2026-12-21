#!/usr/bin/env bash
# Optional CPU model server for the panel and the evaluation. The ordinary tests use a scripted model.
set -euo pipefail
umask 077

fail() { echo "$*" >&2; exit 1; }
[[ $(uname -sm) == 'Linux x86_64' ]] || fail 'Local Qwen requires Linux x86-64. Use MODEL_URL and MODEL_NAME for a compatible endpoint.'
port=${REVIEW_MODEL_PORT:-18095}
[[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] || fail 'Use a port from 1 to 65535.'
cache=${XDG_CACHE_HOME:-$HOME/.cache}/odyssey-review
server=${LLAMA_SERVER:-$cache/llama-env/bin/llama-server}
model=${MODEL_FILE:-$cache/qwen3-4b-q4_k_m.gguf}
digest=f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a
url=https://huggingface.co/unsloth/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf

verify() {
  local actual
  actual=$(sha256sum < "$1")
  [[ ${actual%% *} == "$2" ]] || fail "$3 checksum mismatch. Check the download or supplied file."
}

if [[ ! -x $server ]]; then
  [[ -z ${LLAMA_SERVER:-} ]] || fail 'LLAMA_SERVER must point to an executable.'
  mkdir -p "$cache"
  staging=
  installer=$(command -v micromamba || true)
  if [[ -z $installer ]]; then
    # Extract only the executable from the pinned archive after verifying it.
    staging=$(mktemp -d "$cache/installer.XXXXXXXX")
    trap 'rm -rf -- "$staging"' EXIT
    echo 'Downloading micromamba 2.10.0 for the CPU runtime.'
    curl -fsSL --retry 3 https://micro.mamba.pm/api/micromamba/linux-64/2.10.0 -o "$staging/mm.tar.bz2"
    verify "$staging/mm.tar.bz2" 9a97976244929bbae28fb1fae504e74a3e7e6d1932870e3a03321f01b7fbd07b micromamba
    if command -v bzip2 >/dev/null; then
      tar -xjf "$staging/mm.tar.bz2" -C "$staging" bin/micromamba
    elif command -v python3 >/dev/null; then
      python3 - "$staging" <<'PY'
from pathlib import Path
import sys, tarfile
root = Path(sys.argv[1])
with tarfile.open(root / 'mm.tar.bz2', 'r:bz2') as archive:
    archive.extract('bin/micromamba', root)
PY
    else
      fail 'Install bzip2 or Python 3, or set LLAMA_SERVER to an existing llama-server binary.'
    fi
    installer="$staging/bin/micromamba"
  fi
  # The explicit file pins the complete runtime and skips channel metadata resolution.
  "$installer" create --no-rc -y -p "$cache/llama-env" --file "$(dirname "$0")/llama-linux-64.txt"
  if [[ -n ${staging:-} ]]; then
    rm -rf -- "$staging"
    trap - EXIT
  fi
fi

# Publish a new download to the cache only after its checksum matches.
if [[ ! -f $model ]]; then
  [[ -z ${MODEL_FILE:-} ]] || fail 'MODEL_FILE must point to the Qwen3-4B Q4_K_M file.'
  mkdir -p "$cache"
  partial=$(mktemp "$cache/qwen.XXXXXXXX")
  trap 'rm -f -- "$partial"' EXIT
  echo 'Downloading Qwen3-4B Q4_K_M (about 2.5 GB).'
  curl -fsSL --retry 3 -o "$partial" "$url"
  verify "$partial" "$digest" Qwen
  mv "$partial" "$model"
  trap - EXIT
else
  verify "$model" "$digest" Qwen
fi

if [[ ${1:-} == --prepare ]]; then exit 0; fi
# The server uses greedy decoding with thinking off and at most 700 output tokens.
# Different runs can still select different tool calls.
exec "$server" -m "$model" -a qwen3-4b --host 127.0.0.1 --port "$port" \
  -c 8192 -np 1 --jinja --reasoning-budget 0 --temp 0 -n 700
