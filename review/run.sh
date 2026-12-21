#!/usr/bin/env bash
# Run only from the exported folder. Never use the developer's database or .dev.vars.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
mode=${1:-check}
shift || true
usage() {
  echo "Usage: bash review/run.sh check|mutants|smoke|browser|serve [--local]|eval [--local] [case-prefix ...]" >&2
  exit 2
}
case "$mode" in
  check|mutants|browser|smoke) [[ $# -eq 0 ]] || usage ;;
  serve|eval)
    if [[ ${1:-} == --local ]]; then
      shift
      # The explicit local option must never route requests to an inherited remote endpoint.
      unset MODEL_URL
      export REVIEW_LOCAL_MODEL=1
    fi
    [[ $mode == eval || $# -eq 0 ]] || usage
    ;;
  *) usage ;;
esac
[[ -f SHA256SUMS ]] || { echo "Run inside the exported review folder." >&2; exit 1; }
[[ $EUID != 0 ]] || { echo "PostgreSQL requires a non-root user." >&2; exit 1; }
if [[ -d /usr/lib/postgresql/17/bin ]]; then export PATH="/usr/lib/postgresql/17/bin:$PATH"; fi
for tool in node pnpm postgres initdb pg_ctl sha256sum; do
  command -v "$tool" >/dev/null || { echo "Missing $tool. Check PATH or use Docker." >&2; exit 1; }
done
[[ -d node_modules ]] || { echo "Run pnpm install --frozen-lockfile first." >&2; exit 1; }
sha256sum -c SHA256SUMS > /dev/null || { echo "Package changed. Extract a fresh copy." >&2; exit 1; }
# The setup and test scripts prefer environment variables over the temporary .dev.vars.
# Use only this review's database, credentials and clock. Keep explicit model overrides.
unset DATABASE_URL POSTGRES_PASSWORD LINDEN_TOKEN CAIS_TOKEN DEMO_NOW
# node-postgres also reads libpq settings such as PGSSLMODE and PGOPTIONS.
for name in "${!PG@}"; do unset "$name"; done
export WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true
umask 077
work=$(mktemp -d /tmp/odyssey.XXXXXXXX)
stop_child() {
  kill "$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}
cleanup() {
  if [[ -n ${panel_pid:-} ]]; then stop_child "$panel_pid"; fi
  if [[ -n ${model_pid:-} ]]; then stop_child "$model_pid"; fi
  if [[ -s "$work/data/postmaster.pid" ]]; then
    pg_ctl -D "$work/data" -m fast -w stop || { echo "Check PostgreSQL in $work" >&2; return 1; }
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$work/app"
while read -r hash file; do
  mkdir -p "$work/app/$(dirname "$file")"
  cp "$file" "$work/app/$file"
done < SHA256SUMS
ln -s "$root/node_modules" "$work/app/node_modules"
cd "$work/app"
# Keep the isolated database and any managed model separate from existing local services.
loopback_port() {
  node -e "const s = require('net').createServer().listen(Number(process.argv[1]),'127.0.0.1', () => {console.log(s.address().port); s.close()})" "${1:-0}"
}
port=$(loopback_port)
random_hex() { node -p "require('crypto').randomBytes(24).toString('hex')"; }
password=$(random_hex)
printf '%s\n' "$password" > "$work/pw"
initdb -D "$work/data" -U reviewer --no-locale -E UTF8 -A scram-sha-256 --pwfile="$work/pw" >/dev/null
pg_ctl -D "$work/data" -l "$work/postgres.log" -o "-h 127.0.0.1 -p $port -k $work" -w start || {
  tail "$work/postgres.log" >&2
  exit 1
}
cat > .dev.vars <<VARS
DATABASE_URL=postgresql://reviewer:$password@127.0.0.1:$port/postgres
LINDEN_TOKEN=$(random_hex)
CAIS_TOKEN=$(random_hex)
DEMO_NOW=2026-12-18T19:55:00Z
VARS
local_model=0
if [[ ${REVIEW_LOCAL_MODEL:-0} == 1 && -z ${MODEL_URL:-} && ( $mode == eval || $mode == serve ) ]]; then
  local_model=1
  unset MODEL_NAME MODEL_KEY MODEL_API
  command -v curl >/dev/null || { echo "Local inference requires curl." >&2; exit 1; }
  REVIEW_MODEL_PORT=$(loopback_port "${REVIEW_MODEL_PORT:-0}")
  export REVIEW_MODEL_PORT
fi
node --input-type=module <<'CONFIG'
import { appendFileSync } from 'node:fs'
const { MODEL_URL, MODEL_NAME, MODEL_KEY, MODEL_API, REVIEW_MODEL_PORT } = process.env
const config = {
  MODEL_URL: MODEL_URL || 'http://127.0.0.1:' + (REVIEW_MODEL_PORT || '18095') + '/v1',
  MODEL_NAME: MODEL_NAME || 'qwen3-4b',
  MODEL_KEY: MODEL_KEY || '',
  MODEL_API: MODEL_API ?? 'chat-completions',
}
for (const [name, value] of Object.entries(config)) {
  if (/["\\\r\n]/.test(value)) throw Error('Invalid characters in ' + name)
  appendFileSync('.dev.vars', name + '="' + value + '"\n')
}
CONFIG
pnpm run setup --external
if [[ $local_model == 1 ]]; then
  # Let the first download finish before starting the server readiness timeout.
  echo "Preparing and verifying local Qwen."
  bash review/model.sh --prepare
  echo "Starting local Qwen on loopback."
  bash review/model.sh > "$work/model.log" 2>&1 &
  model_pid=$!
  health="http://127.0.0.1:$REVIEW_MODEL_PORT/health"
  for ((attempt=0; attempt<120; attempt++)); do
    if ! kill -0 "$model_pid" 2>/dev/null; then tail -10 "$work/model.log" >&2; exit 1; fi
    if curl -fs --max-time 2 "$health" >/dev/null; then break; fi
    sleep 1
  done
  if ! curl -fsS --max-time 3 "$health" >/dev/null; then
    echo "Qwen failed to start. Check available memory and AVX2 support, or set MODEL_URL and MODEL_NAME." >&2
    exit 1
  fi
elif [[ -z ${MODEL_URL:-} && $mode == eval ]]; then
  if ! node -e "fetch('http://127.0.0.1:' + (process.env.REVIEW_MODEL_PORT || '18095') + '/health', {signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; then
    echo "No local model is ready. On native Linux, run bash review/run.sh eval --local." >&2
    echo "For Docker, build with WITH_MODEL=1. For another endpoint, set MODEL_URL and MODEL_NAME." >&2
    exit 1
  fi
fi
case "$mode" in
  check)
    # A second setup run must leave the seeded data as it is.
    pnpm run setup --external
    pnpm check:generated
    pnpm test
    pnpm build
    pnpm orders:reject-due
    echo 'Review checks passed.'
    ;;
  eval)
    # Keep the conversations on a miss while returning the evaluator's status.
    status=0
    pnpm eval "$@" || status=$?
    mkdir -p "$root/test-results"
    cp -r test-results/. "$root/test-results/"
    echo "Conversations and traces written to $root/test-results"
    exit "$status"
    ;;
  mutants) pnpm test:mutants ;;
  browser) python3 tests/browser/assistant.py ;;
  serve|smoke)
    pnpm exec vite build web
    node review/serve.mjs "$mode" &
    panel_pid=$!
    wait "$panel_pid"
    unset panel_pid
    ;;
esac
