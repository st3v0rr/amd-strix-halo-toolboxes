#!/bin/bash
#
# Starts loom-serve on the container's loopback, waits until the model is ready,
# then starts Caddy on the published port. Either one exiting stops the
# container, so a crashed loom-serve never leaves a proxy answering in front of
# nothing.
#
# Environment:
#   MODEL_PATH            Loom package directory or its model.json (required)
#   API_KEY_FILE/API_KEY  the key clients must send as a bearer token (required;
#                         the file wins)
#   PORT                  published port (default 11434)
#   LOOM_MODEL_NAME       the model name clients send (default: the card's model
#                         ID). Unlike llama-server, Loom routes by this name, so
#                         a request naming anything else gets an error.
#   LOOM_ANY_MODEL        1 (default): accept any model name in chat and
#                         completion requests, as llama-server does, by
#                         rewriting it to the served name; 0: Loom's own
#                         routing, which refuses other names
#   LOOM_MODEL_KIND       the package's service kind (default text)
#   LOOM_PRESET           named preset of the package (default: the card's own)
#   LOOM_POOL_BACKING     fixed (default) or elastic
#   LOOM_MEMORY_BYTES     elastic only: memory budget, e.g. 83gib
#   LOOM_SPIN_NS          active-wait spin for GPU completions (default: as long
#                         as possible, as the packages' own measurements use)
#   LOOM_READY_TIMEOUT    seconds to wait for the model (default 1800)
#
# Arguments are passed on to loom-serve.
set -euo pipefail

fail() { echo "loom-entrypoint: $*" >&2; exit 2; }

PORT="${PORT:-11434}"
export LOOM_INTERNAL_PORT="${LOOM_INTERNAL_PORT:-8081}"
ALIAS_PORT="${LOOM_ALIAS_PORT:-8082}"
[[ "$PORT" != "$LOOM_INTERNAL_PORT" && "$PORT" != "$ALIAS_PORT" ]] \
  || fail "PORT must differ from the internal ports ($LOOM_INTERNAL_PORT, $ALIAS_PORT)."
case "${LOOM_ANY_MODEL:-1}" in 0|1) ;; *) fail "LOOM_ANY_MODEL must be 0 or 1." ;; esac

# Fail closed: no key, no service.
KEY=""
if [[ -n "${API_KEY_FILE:-}" ]]; then
  [[ -r "$API_KEY_FILE" ]] || fail "API_KEY_FILE $API_KEY_FILE is not readable."
  KEY="$(tr -d '\r\n' < "$API_KEY_FILE")"
elif [[ -n "${API_KEY:-}" ]]; then
  KEY="$API_KEY"
fi
[[ -n "$KEY" ]] || fail "no API key: set API_KEY_FILE or API_KEY."
# The key never goes to loom-serve's environment.
unset API_KEY

[[ -n "${MODEL_PATH:-}" ]] || fail "MODEL_PATH is not set."
[[ -e "$MODEL_PATH" ]] || fail "MODEL_PATH $MODEL_PATH does not exist."

BACKING="${LOOM_POOL_BACKING:-fixed}"
SPIN="${LOOM_SPIN_NS:-4294967295}"
MODEL_ARG="$MODEL_PATH"
PRESET_ARGS=()
if [[ -n "${LOOM_MODEL_NAME:-}" ]]; then
  # A deployment document serves the card under another name. Loom reads the
  # card relative to base_directory, so the package itself stays read-only.
  if [[ -d "$MODEL_PATH" ]]; then BASE="$MODEL_PATH"; CARD="model.json"
  else BASE="$(dirname "$MODEL_PATH")"; CARD="$(basename "$MODEL_PATH")"; fi
  [[ -r "$BASE/$CARD" ]] || fail "no model card at $BASE/$CARD."
  DEPLOYMENT=/tmp/loom-deployment.json
  python - "$BASE" "$CARD" "$LOOM_MODEL_NAME" "${LOOM_MODEL_KIND:-text}" "${LOOM_PRESET:-}" "$DEPLOYMENT" <<'PY' \
    || fail "cannot build the deployment for LOOM_MODEL_NAME."
import json, sys
base, card, name, kind, preset, out = sys.argv[1:7]
presets = list(json.load(open(f"{base}/{card}")).get("presets", {}))
if not preset:
    if len(presets) != 1:
        sys.exit(f"the card has {len(presets)} presets ({', '.join(presets)}); set LOOM_PRESET")
    preset = presets[0]
elif preset not in presets:
    sys.exit(f"preset {preset!r} is not in the card ({', '.join(presets)})")
json.dump({"base_directory": base, "name": name, "model": {"path": card, "preset": preset},
           "definition": {"kind": kind}}, open(out, "w"))
PY
  MODEL_ARG="$DEPLOYMENT"
elif [[ -n "${LOOM_PRESET:-}" ]]; then
  PRESET_ARGS=(--preset="$LOOM_PRESET")
fi
ARGS=(--model="$MODEL_ARG" "--device=amdgpu://?completion_spin_ns=${SPIN}"
      --listen="127.0.0.1:${LOOM_INTERNAL_PORT}" --pool_backing="$BACKING" "${PRESET_ARGS[@]}")
case "$BACKING" in
  fixed)
    [[ -z "${LOOM_MEMORY_BYTES:-}" ]] || fail "LOOM_MEMORY_BYTES needs LOOM_POOL_BACKING=elastic." ;;
  elastic)
    [[ -z "${LOOM_MEMORY_BYTES:-}" ]] || ARGS+=(--memory_bytes="$LOOM_MEMORY_BYTES") ;;
  *) fail "LOOM_POOL_BACKING must be fixed or elastic, not '$BACKING'." ;;
esac

LOOM_PID=""
CADDY_PID=""
ALIAS_PID=""
stop() {
  [[ -z "$CADDY_PID" ]] || kill -TERM "$CADDY_PID" 2>/dev/null || true
  [[ -z "$ALIAS_PID" ]] || kill -TERM "$ALIAS_PID" 2>/dev/null || true
  [[ -z "$LOOM_PID" ]] || kill -TERM "$LOOM_PID" 2>/dev/null || true
  wait 2>/dev/null || true
  exit 143
}
trap stop TERM INT

echo "loom-entrypoint: starting loom-serve (${MODEL_PATH}${LOOM_MODEL_NAME:+ as ${LOOM_MODEL_NAME}}, pool ${BACKING})"
loom-serve "${ARGS[@]}" "$@" &
LOOM_PID=$!

# loom-serve reports "ready" before the model's kernels are compiled; the model
# is usable once /v1/models lists it.
DEADLINE=$(( $(date +%s) + ${LOOM_READY_TIMEOUT:-1800} ))
until curl -fsS "http://127.0.0.1:${LOOM_INTERNAL_PORT}/v1/models" 2>/dev/null | grep -q '"id"'; do
  if ! kill -0 "$LOOM_PID" 2>/dev/null; then
    wait "$LOOM_PID" && code=0 || code=$?
    echo "loom-entrypoint: loom-serve exited ($code) before the model was ready." >&2
    exit "$(( code == 0 ? 1 : code ))"
  fi
  if (( $(date +%s) > DEADLINE )); then
    echo "loom-entrypoint: model not ready after ${LOOM_READY_TIMEOUT:-1800}s." >&2
    kill -TERM "$LOOM_PID" 2>/dev/null || true
    exit 1
  fi
  sleep 2
done
CHAT_UPSTREAM="127.0.0.1:${LOOM_INTERNAL_PORT}"
PIDS=("$LOOM_PID")
if [[ "${LOOM_ANY_MODEL:-1}" == "1" ]]; then
  SERVED="$(curl -fsS "http://127.0.0.1:${LOOM_INTERNAL_PORT}/v1/models" \
    | python -c 'import json, sys; print(json.load(sys.stdin)["data"][0]["id"])')"
  python /usr/local/lib/loom/model-alias.py "$ALIAS_PORT" "$LOOM_INTERNAL_PORT" "$SERVED" &
  ALIAS_PID=$!
  PIDS+=("$ALIAS_PID")
  until curl -s -o /dev/null "http://127.0.0.1:${ALIAS_PORT}/" 2>/dev/null; do
    kill -0 "$ALIAS_PID" 2>/dev/null || { echo "loom-entrypoint: model-alias failed to start." >&2; exit 1; }
    sleep 0.2
  done
  CHAT_UPSTREAM="127.0.0.1:${ALIAS_PORT}"
  echo "loom-entrypoint: any model name is served as ${SERVED}"
fi
echo "loom-entrypoint: model ready, publishing port ${PORT}"

LOOM_API_KEY="$KEY" PORT="$PORT" LOOM_CHAT_UPSTREAM="$CHAT_UPSTREAM" \
  caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
CADDY_PID=$!
PIDS+=("$CADDY_PID")

# Whichever exits first takes the container down with it.
wait -n "${PIDS[@]}" && code=0 || code=$?
echo "loom-entrypoint: a process exited ($code); stopping." >&2
kill -TERM "${PIDS[@]}" 2>/dev/null || true
wait 2>/dev/null || true
exit "$(( code == 0 ? 1 : code ))"
