# Llama Server Toolboxes - Quick Start

This guide shows how to pull and run the AMD Strix Halo Llama Server Docker images.

## Available Images

| Image | Description |
|-------|-------------|
| `vulkan-radv` | Vulkan backend with RADV driver (Mesa, Fedora 44). Most stable and compatible — recommended for most models. |
| `rocm-10.0` | ROCm 10.0 backend (Fedora 44). Current stable ROCm Core SDK build. |
| `rocm-10.2` | ROCm 10.2 backend (Fedora 44). Same build on the newer ROCm Core SDK; built only by this fork. |
| `rocm-10.0-strix-llama` | Experimental: `halo-box/strix-llama.cpp` on a custom retained-PM4 ROCr/HIP runtime. Upstream reports it as the fastest stack for Qwen3.8-Flash-Next. Rebuilt when its engine or runtime branch moves. |

Apart from `rocm-10.2`, these mirror the stable backends of the upstream project
[`kyuz0/amd-strix-halo-toolboxes`](https://github.com/kyuz0/amd-strix-halo-toolboxes),
plus its experimental `rocm-10.0-strix-llama`, with `llama-server` as the
container entrypoint instead of a shell. For that one, see
[the README](README.md#the-strix-llama-image).

> **This is the manual path.** [`webui/`](webui/README.md) does everything on
> this page — pulling images, downloading models, starting and stopping servers,
> live logs — from a JWT-protected web interface that autostarts with the
> machine, and it is how the box is normally run. Install it with
> `cd webui && ./install.sh`.
>
> `run-llama-server.sh` stays regardless of whether you use it: `npm run
> test:parity` in `webui/` runs this very script against a fake podman and
> diffs its arguments against the ones the web interface builds. It is the
> independent reference that keeps the two honest.

> The retired tags `rocm-7.14`, `rocm-7.1.1`, `rocm-7.2`, `rocm7-nightlies`, `rocm-6.4.4` and
> `vulkan-amdvlk` are no longer built. Existing images stay on Docker Hub but
> receive no new llama.cpp builds — use `rocm-10.0` or `vulkan-radv` instead.

## Pulling Images

Pull a specific image:
```bash
docker pull docker.io/st3v0rr/amd-strix-halo-toolboxes:rocm-10.0
```

Pull all images:
```bash
docker pull docker.io/st3v0rr/amd-strix-halo-toolboxes:vulkan-radv
docker pull docker.io/st3v0rr/amd-strix-halo-toolboxes:rocm-10.0
```

## Running Images

The images come with default configuration and will automatically start `llama-server` when run.

### Default Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `MODEL_PATH` | `/workspace/models/gpt-oss-120b-F16/gpt-oss-120b-F16.gguf` | Path to the model file |
| `PORT` | `11434` | Server port |
| `CTX_SIZE` | `90000` | Context size |
| `GPU_LAYERS` | `999` | Number of GPU layers to offload |
| `THREADS` | `16` | Number of CPU threads |
| `API_KEY` | `abcde` | API key for authentication |

### Vulkan Backend (RADV)

**vulkan-radv:**
```bash
docker run -it --rm \
  --device /dev/dri \
  --group-add video \
  --security-opt seccomp=unconfined \
  -p 11434:11434 \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:vulkan-radv
```

### ROCm Backends

**rocm-10.0:**
```bash
docker run -it --rm \
  --device /dev/dri \
  --device /dev/kfd \
  --group-add video \
  --group-add render \
  --security-opt seccomp=unconfined \
  -p 11434:11434 \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:rocm-10.0
```

**rocm-10.0-strix-llama** runs the same way, with the image name swapped. Via
`run-llama-server.sh` it additionally gets `--lazy-mode on-direct`, detected from
the image.

## Looking inside an image

The refresh scripts that turned these into Toolbx containers are gone — the web
interface manages the containers, and for a one-off look a throwaway container
is less ceremony:

```bash
podman run --rm -it \
  --device /dev/dri --device /dev/kfd \
  --group-add video --group-add render \
  --security-opt seccomp=unconfined \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:rocm-10.0 bash
```

`llama-cli`, `llama-bench` and `gguf-vram-estimator.py` are all on the PATH in
there.

## Running with Custom Model

To use your own model, mount the model directory and override the `MODEL_PATH` environment variable:

```bash
docker run -it --rm \
  --device /dev/dri \
  --device /dev/kfd \
  --group-add video \
  --group-add render \
  --security-opt seccomp=unconfined \
  -p 11434:11434 \
  -v /path/to/models:/workspace/models \
  -e MODEL_PATH=/workspace/models/my-model.gguf \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:rocm-10.0
```

## Vision Models

A multimodal model needs its projector alongside the weights. Pass it with
`--mmproj`, relative to the models directory just like `--model`:

```bash
./run-llama-server.sh \
  --model Qwen3-VL-8B-GGUF/Qwen3-VL-8B-Q8_0.gguf \
  --mmproj Qwen3-VL-8B-GGUF/mmproj-F16.gguf \
  --api-key example-key
```

The script checks that the file exists before starting the container. Without a
projector the server comes up fine and then refuses every image, with nothing in
the log pointing at the cause.

The web interface finds the projector for a selected model on its own — see
[webui/README.md](webui/README.md#vision-modelle).

## Speculative Decoding

A small model drafts several tokens ahead, the real one verifies them in a
single pass. `--spec-type` travels with `--spec-draft-model`: on its own
llama-server accepts the flag and drafts nothing, which is silent — the MTP
heads for Qwen3.8-Flash-Next live in an `MTP/` subfolder its auto-discovery
does not search. The script refuses rather than start something that quietly
does nothing.

```bash
./run-llama-server.sh \
  --model Qwen3.8-Flash-Next-GGUF/UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL.gguf \
  --spec-type draft-mtp \
  --spec-draft-model Qwen3.8-Flash-Next-GGUF/MTP/mtp-Qwen3.8-Flash-Next-shared-Q8_0.gguf \
  --spec-draft-n-max 5 \
  --api-key example-key
```

The one exception is `draft-mtp` on a model that carries its own MTP head in
the model file, such as Qwen4: leave out `--spec-draft-model` and llama.cpp
loads the head from the model. The script cannot check that the head is there
(the web interface reads the GGUF metadata for it) and only prints a reminder;
without a head the server runs without the speed-up. Depth 2 is the measured
sweet spot for Qwen4.

```bash
./run-llama-server.sh \
  --model Qwen4-35B-A3B-GGUF/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf \
  --spec-type draft-mtp \
  --spec-draft-n-max 2 \
  --api-key example-key
```

`draft-simple` takes any smaller model of the same family; `draft-eagle3`,
`draft-dflash` and `draft-dspark` each need a checkpoint converted for that
method and trained for the specific target, and dspark currently supports Qwen3
backbones only. See
[docs/speculative.md](https://github.com/ggml-org/llama.cpp/blob/master/docs/speculative.md).

## Running with Custom Configuration

Override multiple environment variables:

```bash
docker run -it --rm \
  --device /dev/dri \
  --device /dev/kfd \
  --group-add video \
  --group-add render \
  --security-opt seccomp=unconfined \
  -p 8080:8080 \
  -v /path/to/models:/workspace/models \
  -e MODEL_PATH=/workspace/models/my-model.gguf \
  -e PORT=8080 \
  -e CTX_SIZE=4096 \
  -e GPU_LAYERS=99 \
  -e THREADS=8 \
  -e API_KEY=my-secret-key \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:rocm-10.0
```

## VRAM Estimation

The images include a helper script to estimate VRAM usage for GGUF models:

```bash
docker run -it --rm \
  --device /dev/dri \
  --device /dev/kfd \
  --group-add video \
  --group-add render \
  --security-opt seccomp=unconfined \
  -v /path/to/models:/workspace/models \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:rocm-10.0 \
  gguf-vram-estimator.py /workspace/models/model.gguf
```

## Testing the Server

Once the server is running, test it with curl:

```bash
# With API key
curl http://localhost:11434/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer abcde" \
  -d '{
    "model": "gpt-oss-120b-F16",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'

# With custom API key 
curl http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-key" \
  -d '{
    "model": "my-model",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```
