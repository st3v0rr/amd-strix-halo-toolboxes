# Loom

AMD's [Loom](https://github.com/ROCm/hrx-system) serving stack (`hrx-loom`) as a server container for Strix Halo (gfx1151). It serves a Loom package through an OpenAI-style API on one port with an API key, like the `llama-server` images.

Loom runs generated, model-specific GPU programs. For Qwen4-35B-A3B on a Strix Halo it measured well ahead of the best `llama.cpp` setup with the same GGUF (December 2026, on one box, client-side, tok/s):

| | Loom | llama.cpp (Vulkan, MTP) |
|---|---|---|
| decode, code / text | 103 / 80 | 76 / 59 |
| prompt processing, 8k tokens | ~3300 | ~1050–1200 |
| 4 concurrent requests, total | ~195–218 | ~85–120 |

For the models on the other boxes (Ornith-1.5-122B, Qwen3.8-Flash-Next) the packages' own numbers do not beat the tuned `llama.cpp` setups at decoding, only at prompt processing.

Published as `:loom`, plus immutable `:loom_<timestamp>` tags.

## What is in the image

- **hrx-loom**, pinned in [`requirements.txt`](requirements.txt). No ROCm: Loom drives the GPU through the kernel driver, so the image only needs `/dev/dri` and `/dev/kfd`.
- **Caddy**, pinned by version and SHA-512, as the only way in.
- **[`entrypoint.sh`](entrypoint.sh)** starts `loom-serve` on the container's loopback, waits until the model is listed, then starts Caddy on the published port. If either process exits, the container stops.

No model weights: a Loom package comes from a mount.

## Security model

`loom-serve` has no authentication, and its HTTP API can register models and upload programs. It therefore listens on `127.0.0.1` inside the container only. [`Caddyfile`](Caddyfile) lets through:

| Route | Access |
|---|---|
| `GET /health` | public, like llama-server's. Caddy starts only once the model is ready, so 200 means ready and a refused connection means still loading. |
| `POST /v1/chat/completions` | with the API key |
| `POST /v1/completions` | with the API key |
| `GET /v1/models` | with the API key |

A request without the right key gets 401; everything else, including `/v1/status`, `/v1/models/register`, `/v1/models/variants` and the dashboard, gets 404. The key is compared at request time from Caddy's environment, never handed to `loom-serve`, and never logged (Caddy's access log is off).

Without a key the container refuses to start (exit 2).

## Running it

```bash
podman run -d --name qwen4-loom \
  --device /dev/dri --device /dev/kfd --group-add keep-groups \
  --security-opt seccomp=unconfined --cap-drop=all --security-opt=no-new-privileges \
  -p 0.0.0.0:11434:11434 \
  -v /root/models/loom/Qwen4-35B-A3B:/models/package:ro,z \
  -v /root/.config/loom/api-key:/run/secrets/api-key:ro,z \
  -e MODEL_PATH=/models/package \
  -e API_KEY_FILE=/run/secrets/api-key \
  -e LOOM_MODEL_NAME=qwen4 \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:loom
```

The package mount may be read-only. A model is ready about 10–20 seconds after the start, once its kernels are compiled.

| Variable | Default | Meaning |
|---|---|---|
| `MODEL_PATH` | — | Loom package directory, or its `model.json` |
| `API_KEY_FILE` / `API_KEY` | — | the bearer token clients must send; the file wins |
| `PORT` | `11434` | the published port inside the container |
| `LOOM_MODEL_NAME` | the card's model ID | the name clients send as `model` |
| `LOOM_MODEL_KIND` | `text` | the package's service kind |
| `LOOM_PRESET` | the card's selected preset | named preset, for cards with several |
| `LOOM_POOL_BACKING` | `fixed` | `fixed` reserves memory up front and measured about 2 % faster; `elastic` allows `LOOM_MEMORY_BYTES` |
| `LOOM_MEMORY_BYTES` | — | elastic only: memory budget, e.g. `83gib` |
| `LOOM_SPIN_NS` | `4294967295` | active wait for GPU completions, as the packages measure with |
| `LOOM_READY_TIMEOUT` | `1800` | seconds to wait for the model before giving up |

Arguments after the image name go to `loom-serve`.

**Unlike `llama-server`, Loom routes by the `model` field**: a request naming another model gets an error. `GET /v1/models` lists the one name it answers to. `LOOM_MODEL_NAME` sets that name with a Loom deployment document, so the read-only package needs no change.

## Packages

A package is a directory with `model.json`, the Loom programs and `parameter/*.gguf`. Install one with `loom-fetch`, which the image contains:

```bash
podman run --rm -v /root/models/loom:/out:z --entrypoint loom-fetch \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:loom \
  huggingface:loom-fun/Qwen-Qwen4-35B-A3B-loom:chat --output=/out/Qwen4-35B-A3B --no-input
```

If the GGUF is already on disk (for `llama.cpp`, say), `--origin checkpoint=<directory>` makes `loom-fetch` take it from there instead of downloading it again. The programs are generated for the exact tensor types of the card's GGUF, so another GGUF of the same model only works if it was quantized to that same layout.

## Updating hrx-loom

The packages on Hugging Face name the SDK version they were generated for, so the pin moves only by hand. `poll-hrx-loom.yaml` opens an issue when PyPI has a newer release. Before bumping, build the image on a box, check that the packages in use still load and still measure up, and check whether `loom-serve`'s flags, deployment documents or HTTP routes changed.
