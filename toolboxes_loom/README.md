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
- **[`entrypoint.sh`](entrypoint.sh)** starts `loom-serve` on the container's loopback, waits until the model is listed, then starts Caddy on the published port. If any of its processes exits, the container stops.
- **[`model-alias.py`](model-alias.py)**, between Caddy and `loom-serve` for chat and completion requests: Loom routes by the `model` field and refuses every other name, while llama-server ignores it. This sets the field to the served name, so clients set up for llama-server keep working whatever name they send. Standard library only, loopback only, logs nothing. `LOOM_ANY_MODEL=0` turns it off.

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

The web interface starts Loom servers with exactly this command (`server/test/loom-parity.test.js` holds it to every flag here). By hand:

```bash
podman run -d --restart unless-stopped \
  --device /dev/dri --device /dev/kfd --group-add video --group-add render \
  --security-opt seccomp=unconfined --cap-drop=all --security-opt=no-new-privileges \
  -p 11434:11434 --name qwen4-loom \
  -v $HOME/models:/workspace/models:ro,z \
  -v $HOME/.config/strix-halo-webui/loom-keys/qwen4-loom.key:/run/secrets/api-key:ro,z \
  -e MODEL_PATH=/workspace/models/loom/Qwen4-35B-A3B \
  -e API_KEY_FILE=/run/secrets/api-key \
  -e LOOM_MODEL_NAME=qwen4-loom \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:loom
```

The whole model tree is mounted read-only: Loom only reads its package, and a GGUF shared with `llama.cpp` stays where it is. The key file holds the key on one line, mode 0600. The web interface names the model after the container, so clients send the container's name as `model`.

A model is ready about 10–20 seconds after the start, once its kernels are compiled.

| Variable | Default | Meaning |
|---|---|---|
| `MODEL_PATH` | — | Loom package directory, or its `model.json` |
| `API_KEY_FILE` / `API_KEY` | — | the bearer token clients must send; the file wins |
| `PORT` | `11434` | the published port inside the container |
| `LOOM_MODEL_NAME` | the card's model ID | the name Loom serves the model under (`GET /v1/models`) |
| `LOOM_ANY_MODEL` | `1` | `1`: any `model` in a chat or completion request is served, as llama-server does; `0`: only the served name |
| `LOOM_MODEL_KIND` | `text` | the package's service kind |
| `LOOM_PRESET` | the card's selected preset | named preset, for cards with several |
| `LOOM_POOL_BACKING` | `fixed` | `fixed` reserves memory up front and measured about 2 % faster; `elastic` allows `LOOM_MEMORY_BYTES` |
| `LOOM_MEMORY_BYTES` | — | elastic only: memory budget, e.g. `83gib` |
| `LOOM_SPIN_NS` | `4294967295` | active wait for GPU completions, as the packages measure with |
| `LOOM_READY_TIMEOUT` | `1800` | seconds to wait for the model before giving up |

Arguments after the image name go to `loom-serve`.

**Loom routes by the `model` field**, unlike `llama-server`. By default the image accepts any name anyway (see `model-alias.py`); `GET /v1/models` lists the served one, which `LOOM_MODEL_NAME` sets through a Loom deployment document, so the read-only package needs no change.

## What differs from llama-server

Checked against the same model on llama-server (December 2026, Loom 0.3.0, Qwen4 package):

| Works as with llama-server | Not available with Loom |
|---|---|
| chat completions, streaming with usage | `stop` sequences (accepted, ignored) |
| image input (`image_url`), if the package has a projector | `response_format` / JSON schema (accepted, ignored) |
| tool calls | `logprobs`, `n` > 1 (one choice, `logprobs: null`) |
| thinking, separated as `reasoning_content` | presence and frequency penalties (ignored) |
| temperature, top_p, top_k, seed | `/v1/completions` (only for packages that declare it) |
| any `model` name | `/v1/messages` (Anthropic), `/v1/responses`, embeddings |

Loom's documentation says as much: `stop`, penalties and `response_format` are passed to the model program, which may ignore them. A client that relies on any of the right-hand column belongs on a llama-server.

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
