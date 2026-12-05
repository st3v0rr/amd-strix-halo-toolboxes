#!/usr/bin/env bash
#
# Proves that webui's argv builder produces exactly what run-llama-server.sh
# would have executed — by running the real script against a fake podman that
# just prints its arguments, and diffing that against our builder's output.
#
# This is the check that matters: it validates against the script itself rather
# than against anyone's reading of it. Run it after touching podman/argv.js.
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEBUI="$(cd "$HERE/../.." && pwd)"
REPO="$(cd "$WEBUI/.." && pwd)"
SCRIPT="$REPO/run-llama-server.sh"
WORK="$WEBUI/dev/tmp/parity"

[[ -f "$SCRIPT" ]] || { echo "run-llama-server.sh nicht gefunden unter $SCRIPT" >&2; exit 1; }

rm -rf "$WORK"
mkdir -p "$WORK/bin" "$WORK/models"
cp "$HERE/fake-podman" "$WORK/bin/podman"
chmod +x "$WORK/bin/podman"

export PATH="$WORK/bin:$PATH"
# Pin the script's autodetect so both sides get the same extra-args spelling.
export SHX_PARITY_HELP="$WEBUI/dev/fixtures/llama-server-help-old.txt"

MODELS_DIR="$WORK/models"
PASS=0
FAIL=0

mkdir -p "$MODELS_DIR/Qwen3.6-27B-GGUF/Q8_0" "$MODELS_DIR/gpt-oss-120b-GGUF/F16" \
         "$MODELS_DIR/Qwen3-VL-8B-GGUF"
: > "$MODELS_DIR/Qwen3.6-27B-GGUF/Q8_0/Qwen3.6-27B-Q8_0.gguf"
: > "$MODELS_DIR/gpt-oss-120b-GGUF/F16/gpt-oss-120b-F16-00001-of-00003.gguf"
: > "$MODELS_DIR/Qwen3-VL-8B-GGUF/Qwen3-VL-8B-Q8_0.gguf"
: > "$MODELS_DIR/Qwen3-VL-8B-GGUF/mmproj-F16.gguf"
mkdir -p "$MODELS_DIR/Qwen3.8-Flash-Next-GGUF/MTP" "$MODELS_DIR/Qwen3.8-Flash-Next-GGUF/UD-Q4_K_XL"
: > "$MODELS_DIR/Qwen3.8-Flash-Next-GGUF/UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL.gguf"
: > "$MODELS_DIR/Qwen3.8-Flash-Next-GGUF/MTP/mtp-Qwen3.8-Flash-Next-shared-Q8_0.gguf"
mkdir -p "$MODELS_DIR/Qwen4-35B-A3B-GGUF/UD-Q4_K_XL"
: > "$MODELS_DIR/Qwen4-35B-A3B-GGUF/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf"

# run_case <label> <json-spec> -- <script flags...>
# Flags travel as real argv so a value containing spaces stays one argument.
run_case() {
  local label="$1" spec="$2"
  shift 3 # label, spec, and the literal --
  local -a flags=("$@")

  local expected="$WORK/expected.txt" actual="$WORK/actual.txt"

  bash "$SCRIPT" "${flags[@]}" --models-dir "$MODELS_DIR" > "$WORK/script-output.txt" 2>&1 || true

  # The script prints a summary before invoking podman and a success message
  # after it. Keep only what the fake podman echoed: from the leading "run"
  # up to the blank line that follows the last argument.
  awk '/^run$/{found=1} found && NF==0 {exit} found{print}' "$WORK/script-output.txt" > "$expected"

  if [[ ! -s "$expected" ]]; then
    printf '  \033[31m✗\033[0m %s — das Script hat podman nicht aufgerufen:\n' "$label"
    sed 's/^/      /' "$WORK/script-output.txt" | head -n 5
    FAIL=$((FAIL + 1))
    return
  fi

  node "$HERE/build.js" "$spec" > "$actual"

  if diff -u "$expected" "$actual" > "$WORK/diff.txt"; then
    printf '  \033[32m✓\033[0m %s\n' "$label"
    PASS=$((PASS + 1))
  else
    printf '  \033[31m✗\033[0m %s\n' "$label"
    sed 's/^/      /' "$WORK/diff.txt"
    FAIL=$((FAIL + 1))
  fi
}

IMAGE_RADV="docker.io/st3v0rr/amd-strix-halo-toolboxes:vulkan-radv"
IMAGE_ROCM="docker.io/st3v0rr/amd-strix-halo-toolboxes:rocm-10.0"
MODEL_A="Qwen3.6-27B-GGUF/Q8_0/Qwen3.6-27B-Q8_0.gguf"
MODEL_SHARD="gpt-oss-120b-GGUF/F16/gpt-oss-120b-F16-00001-of-00003.gguf"

spec() {
  # spec <name> <image> <port> <modelPath> <apiKey> <ctx> <ngl> <threads> <extraArgs> \
  #      [mmproj] [specType] [specDraftModel] [specDraftNMax]
  cat <<EOF
{"containerName":"$1","image":"$2","hostPort":$3,"modelPath":"$4","apiKey":"$5",
 "modelsDir":"$MODELS_DIR","ctxSize":$6,"gpuLayers":$7,"threads":$8,"extraArgs":"$9",
 "mmprojPath":"${10:-}","specType":"${11:-}","specDraftModel":"${12:-}",
 "specDraftNMax":${13:-null}}
EOF
}

echo "Parity: webui/server/src/podman/argv.js  vs  run-llama-server.sh"
echo

run_case "Standardfall" \
  "$(spec llamacpp-server "$IMAGE_RADV" 11434 "$MODEL_A" example-key 65536 999 12 '-fa 1 --no-mmap')" \
  -- --model "$MODEL_A" --api-key example-key

run_case "Praefix models/ im Modellpfad" \
  "$(spec llamacpp-server "$IMAGE_RADV" 11434 "models/$MODEL_A" example-key 65536 999 12 '-fa 1 --no-mmap')" \
  -- --model "models/$MODEL_A" --api-key example-key

run_case "Gesharded, zweiter Port, eigener Name, ROCm-Image" \
  "$(spec llama-rocm-10.0 "$IMAGE_ROCM" 11435 "$MODEL_SHARD" k2 65536 999 12 '-fa 1 --no-mmap')" \
  -- --model "$MODEL_SHARD" --api-key k2 --name llama-rocm-10.0 --port 11435 --image "$IMAGE_ROCM"

run_case "Abweichende ctx/threads/gpu-layers" \
  "$(spec llamacpp-server "$IMAGE_RADV" 11434 "$MODEL_A" k3 90000 99 16 '-fa 1 --no-mmap')" \
  -- --model "$MODEL_A" --api-key k3 --ctx-size 90000 --threads 16 --gpu-layers 99

run_case "Neue Flash-Attention-Schreibweise via --extra-args" \
  "$(spec llamacpp-server "$IMAGE_RADV" 11434 "$MODEL_A" k4 65536 999 12 '-fa on --load-mode none')" \
  -- --model "$MODEL_A" --api-key k4 --extra-args '-fa on --load-mode none'

# The script autodetects when --extra-args is absent; point its probe at the
# new-spelling fixture and it must produce the new flags on its own.
SHX_PARITY_HELP="$WEBUI/dev/fixtures/llama-server-help-new.txt" \
run_case "Autodetect erkennt --load-mode am Image" \
  "$(spec llamacpp-server "$IMAGE_RADV" 11434 "$MODEL_A" k5 65536 999 12 '-fa on --load-mode none')" \
  -- --model "$MODEL_A" --api-key k5

MODEL_VL="Qwen3-VL-8B-GGUF/Qwen3-VL-8B-Q8_0.gguf"
MMPROJ_VL="Qwen3-VL-8B-GGUF/mmproj-F16.gguf"

run_case "Vision-Modell mit --mmproj" \
  "$(spec llama-vl "$IMAGE_RADV" 11434 "$MODEL_VL" k6 65536 999 12 '-fa 1 --no-mmap' "$MMPROJ_VL")" \
  -- --model "$MODEL_VL" --api-key k6 --name llama-vl --mmproj "$MMPROJ_VL"

run_case "Projektorpfad mit Praefix models/" \
  "$(spec llama-vl "$IMAGE_RADV" 11434 "$MODEL_VL" k7 65536 999 12 '-fa 1 --no-mmap' "$MMPROJ_VL")" \
  -- --model "$MODEL_VL" --api-key k7 --name llama-vl --mmproj "models/$MMPROJ_VL"

MODEL_FN="Qwen3.8-Flash-Next-GGUF/UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL.gguf"
DRAFT_FN="Qwen3.8-Flash-Next-GGUF/MTP/mtp-Qwen3.8-Flash-Next-shared-Q8_0.gguf"

run_case "MTP mit Draft-Modell und Draft-Anzahl" \
  "$(spec llama-mtp "$IMAGE_RADV" 11434 "$MODEL_FN" k8 65536 999 12 '-fa 1 --no-mmap' '' draft-mtp "$DRAFT_FN" 5)" \
  -- --model "$MODEL_FN" --api-key k8 --name llama-mtp \
     --spec-type draft-mtp --spec-draft-model "$DRAFT_FN" --spec-draft-n-max 5

run_case "Speculative ohne Draft-Anzahl" \
  "$(spec llama-mtp "$IMAGE_RADV" 11434 "$MODEL_FN" k9 65536 999 12 '-fa 1 --no-mmap' '' draft-dspark "$DRAFT_FN")" \
  -- --model "$MODEL_FN" --api-key k9 --name llama-mtp \
     --spec-type draft-dspark --spec-draft-model "$DRAFT_FN"

run_case "Draft-Modellpfad mit Praefix models/" \
  "$(spec llama-mtp "$IMAGE_RADV" 11434 "$MODEL_FN" k10 65536 999 12 '-fa 1 --no-mmap' '' draft-mtp "$DRAFT_FN" 3)" \
  -- --model "$MODEL_FN" --api-key k10 --name llama-mtp \
     --spec-type draft-mtp --spec-draft-model "models/$DRAFT_FN" --spec-draft-n-max 3

MODEL_Q4="Qwen4-35B-A3B-GGUF/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf"

run_case "MTP aus der Modelldatei, ohne Draft-Modell" \
  "$(spec llama-q4 "$IMAGE_RADV" 11434 "$MODEL_Q4" k12 65536 999 12 '-fa 1 --no-mmap' '' draft-mtp '' 2)" \
  -- --model "$MODEL_Q4" --api-key k12 --name llama-q4 \
     --spec-type draft-mtp --spec-draft-n-max 2

run_case "Vision und Speculative zusammen" \
  "$(spec llama-vl "$IMAGE_RADV" 11434 "$MODEL_VL" k11 65536 999 12 '-fa 1 --no-mmap' "$MMPROJ_VL" draft-mtp "$DRAFT_FN" 5)" \
  -- --model "$MODEL_VL" --api-key k11 --name llama-vl --mmproj "$MMPROJ_VL" \
     --spec-type draft-mtp --spec-draft-model "$DRAFT_FN" --spec-draft-n-max 5

echo
if [[ $FAIL -eq 0 ]]; then
  printf '\033[32m%d/%d Faelle identisch.\033[0m\n' "$PASS" "$((PASS + FAIL))"
else
  printf '\033[31m%d von %d Faellen weichen ab.\033[0m\n' "$FAIL" "$((PASS + FAIL))"
  exit 1
fi

# The media API has no script to diff against; its reference is the service's
# own config loader. The argv side (the documented hardened command) is
# checked by server/test/media-parity.test.js.
echo
echo "Parity: Media-API-Umgebung  vs  toolboxes_media_api/src/media_api/config.py"
echo
node "$HERE/media.mjs"
