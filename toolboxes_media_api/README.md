# Media API — image, video and speech-to-text for Strix Halo

An authenticated HTTP API plus a browser playground for **Qwen-Image-2512** (text → image),
**Qwen-Image-Edit-2511** (image edit), **Qwen-Image-2.1** (text → image and edit in one model,
with transparency) and **MiniMax-H3** (text/image/start-end/reference → video
with stereo audio), and for speech-to-text with **Whisper large-v3-turbo** and **Qwen3-ASR**,
on AMD Ryzen AI Max "Strix Halo" (gfx1151). A Python service on diffusers and transformers.
The image holds no weights: models, the Hugging Face
cache, outputs, uploads and job state live in mounts.

## Run it

```bash
install -d -m 700 "$HOME/.config/media-api"
umask 077
python3 -c 'import secrets; print(secrets.token_urlsafe(32))' > "$HOME/.config/media-api/api-key"
./build.sh                                   # → media-api-local (AMD ROCm 10.2 torch, gfx1151)
podman run -d --name media-api \
  --device /dev/dri --device /dev/kfd --group-add video --group-add render \
  --cap-drop=all --security-opt=no-new-privileges --security-opt=seccomp=unconfined \
  -p 127.0.0.1:8000:8000 -e MEDIA_HOST=0.0.0.0 \
  -e MEDIA_API_KEY_FILE=/run/secrets/media-api-key \
  -v "$HOME/.config/media-api/api-key:/run/secrets/media-api-key:ro,z" \
  -v "$HOME/media-api-models:/models:ro,z" -v "$HOME/media-api-data:/data:z" \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:media-api
```

This is how the appliance runs it: as root, on the host's rootful Podman — the same Podman,
devices and `video`/`render` groups as its llama.cpp containers, with no Podman mode
of its own to choose. Then open `http://127.0.0.1:8000/ui/`. Without a readable
`MEDIA_API_KEY_FILE` or valid `MEDIA_API_KEY` (or with the commented `.env.example` placeholder)
the container exits with status 2 — it never runs unprotected.

The ROCm userspace currently needs `seccomp=unconfined` on this platform. That disables syscall
filtering, and under rootful Podman a container escape means root on the appliance — the exposure
its llama.cpp containers have as well. This container narrows it where those do not:
all capabilities dropped, `no-new-privileges`, secrets and model weights mounted read-only, and
`seccomp=unconfined` only for the real ROCm backend (the mock backend keeps Podman's filter). No
untested custom seccomp profile is provided. Keep the host port loopback-only unless you mean to
expose it (below).

### Remote access

Publishing port 8000 beyond loopback sends API keys and login credentials over plain HTTP. On a
trusted LAN the web interface can do exactly that (**Reachable from the network** when starting it), and
its Network page lets 8000 through for one source network only. For anything wider, keep
`-p 127.0.0.1:8000:8000`, terminate HTTPS in a reverse proxy on the same host, and set
`MEDIA_COOKIE_SECURE=1`. Configure only explicit HTTPS CORS origins if cross-origin API access is
needed. Prefer `MEDIA_API_KEY_FILE` and `MEDIA_SESSION_SECRET_FILE` mounted from mode-0600 files
(or Podman secrets) instead of environment values.

The model tree (`~/media-api-models`, mounted read-only at `/models`) keeps single-file weights
by role — `diffusion_models/`, `text_encoders/`, `loras/` — beside `diffusers/` for the configs,
tokenizers, schedulers and VAEs those files need (and MiniMax-H3's own weights) and
`huggingface/` for the Hub cache. A tree already laid out this way can be mounted as-is and its
FP8 files are reused. Missing files are reported, never fetched behind your back:

```bash
podman exec media-api media-api-models check                        # what each profile has/lacks
podman exec media-api media-api-models check --json                 # the same, machine-readable
```

Removing a profile is just as explicit, and needs the tree writable — so, like a fetch, in a
one-shot container while the service keeps its read-only mount:

```bash
podman run --rm --network=none -v "$HOME/media-api-models:/models:z" -e MEDIA_MODELS_DIR=/models \
  docker.io/st3v0rr/amd-strix-halo-toolboxes:media-api \
  media-api-models remove qwen-image-2512 --profile bf16 --dry-run   # what would go, what stays
```

`remove` deletes only the files the registry attributes to that profile (the same entries a
fetch writes, matched file by file) plus what huggingface_hub left for them — the
`.cache/huggingface` bookkeeping and `.incomplete` partials of a snapshot directory, a single
file's leftovers in `.stage/`. A file that another profile *complete for at least one task*
still uses stays and is reported as kept: the profiles of a model share their `diffusers/` base,
fp8 and Lightning share the transformer, the Qwen-Image models their text encoder. A profile
that is only partly on disk protects nothing, otherwise two profiles sharing a file could never
be removed. Nothing outside `MEDIA_MODELS_DIR` is touched: a path whose directory resolves
outside the tree is skipped, a symlinked snapshot directory is not followed, a symlinked file is
removed as a link. Emptied snapshot directories are removed, the role directories stay; the
shared Xet chunk cache under `huggingface/` belongs to no model and stays too. `remove` does not
know whether a service is using the files — stop it, or let the web interface check its jobs.

`media-api-models` reads the registry and the model tree, never the API, so it needs no
`MEDIA_API_KEY` and runs in a one-shot container too. `check --json` prints one document
(`version: 1`, per profile `available`, `missing`, `tasks_available`, `downloadable`, and
`removable`, `removable_bytes`, `shared_with` for what `remove` would free);
`fetch … --json` prints JSON lines — a `plan` with sizes from the Hub, then `file`/`fetched`
per entry, `done` or `error`. `remove … --json` prints one document (`version: 1`, `dry_run`,
`files`, `partials`, `kept` with `used_by`, `skipped` with `reason`, `bytes`) or an `error`
event. Every fetch (and the first-use download of `MEDIA_ALLOW_DOWNLOADS`)
first requires the files plus `MEDIA_MIN_FREE_DISK_BYTES` plus headroom (2 %, at least 1 GiB) to be
free. The CLI also runs a guard that ends the process (status 3, partials kept) once free space
drops below the reserve; only with that guard does it accept entries whose size the Hub does not
report — the service's own download refuses them. A token can come from `HF_TOKEN` or, better, a
read-only file named by `HF_TOKEN_PATH`. The web interface (`webui/`) manages the
service this way. **Start Media API** on its Servers page asks for a container name, a host
port, whether to publish beyond loopback and — optionally — a key of one's own, then runs the
command above; key and session secret are 0600 files mounted read-only and never shown. The page
**Media API models** lists the curated models (Qwen-Image-2512, Qwen-Image-Edit-2511, Qwen-Image-2.1, MiniMax-H3, Whisper, Qwen3-ASR)
with their profiles, fetches what a profile lacks only when asked and deletes a profile after
showing the `--dry-run` plan, in a separate one-shot
container while the service keeps its read-only mount (new files appear at their paths only when
complete, so it needs no restart); the token reaches that container only as a per-job read-only
file.

Keep the service's model mount read-only. To fetch pinned model revisions by hand, use a
separate one-shot container with the model mount writable while the service keeps `:ro,z`; do
not make the network service's model mount writable. `MEDIA_ALLOW_DOWNLOADS=1` is therefore not
recommended for the hardened runtime.

`MEDIA_ALLOW_DOWNLOADS=1` lets a job fetch what it lacks on first use instead. Otherwise the
process sets `HF_HUB_OFFLINE=1` and all loads use `local_files_only`.

## API

All routes except `GET /healthz` need `Authorization: Bearer <key>` (or `X-API-Key: <key>`,
switchable off with `MEDIA_ALLOW_X_API_KEY=0`) or a playground session. The OpenAPI document is
at `GET /openapi.json` (authenticated).

| Route | |
| :--- | :--- |
| `GET /healthz` | liveness, `{"status":"ok"}` and nothing else |
| `GET /api/v1/models` | models, profiles, tasks, defaults, constraints, which files are missing |
| `POST /api/v1/uploads` | multipart `file` (PNG/JPEG/WebP) → `upl_…` id |
| `POST /api/v1/images/generations` | text → image |
| `POST /api/v1/images/edits` | `image_ids` (1–3) + prompt → image |
| `POST /api/v1/videos/generations` | text; `start_image_id`; `start_image_id`+`end_image_id` (or end only); `reference_image_ids` (≤ 9) |
| `POST /api/v1/audio/uploads` | multipart `file` (WAV/MP3/M4A/AAC/FLAC/Ogg/WebM, or a video's sound) → `aud_…` id |
| `POST /api/v1/audio/transcriptions` | `audio_id` → transcript (see [Speech-to-text](#speech-to-text)) |
| `GET /api/v1/queue` | queue length: `queued`, `running`, `max_queued`, `workers`, `accepting`, and the `resident` model/profile (or `null`) |
| `GET /api/v1/jobs`, `GET /api/v1/jobs/{id}` | job state |
| `POST /api/v1/jobs/{id}/cancel` | cancel queued or running |
| `GET /api/v1/jobs/{id}/result[?download=1]` | the file |

```bash
curl -s -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"prompt":"a lighthouse at dusk","profile":"lightning-4step","seed":42}' \
  http://127.0.0.1:8000/api/v1/images/generations  # → 202 {"id":"job_…","status":"queued",…}
```

Generation is asynchronous: `202` with a job id at once, then `queued → running →
succeeded | failed | cancelled` (`stage` and `progress` while running). Common fields: `model`,
`profile`, `prompt`, `seed` (random and reported when omitted), `steps`, `width`/`height`,
`output_format` (`png|jpeg|webp`, video `mp4|webm`). Qwen adds `guidance` (true CFG) and
`negative_prompt`; video adds `fps`, `duration_seconds` or `num_frames`, and `audio`.

Everything that can be checked is checked **before** a job exists — task/model/profile
compatibility, sizes, frame grid, fps, unsupported parameters, upload ids, file availability —
and answered with `{"error":{"code","message","details"}}` (`capability_unsupported`,
`validation_error`, `unknown_model`, `model_files_missing`, `queue_full`, …). One worker runs
jobs in order; more than `MEDIA_MAX_QUEUED_JOBS` waiting → `429 queue_full`. Jobs survive a
restart as records; ones that were unfinished come back as `failed/interrupted`.

## Speech-to-text

```bash
curl -s -H "Authorization: Bearer $KEY" -F 'file=@meeting.m4a;type=audio/mp4' \
  http://127.0.0.1:8000/api/v1/audio/uploads           # → 201 {"id":"aud_…","duration_seconds":…}
curl -s -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"audio_id":"aud_…","language":"de","prompt":"Projekt Phoenix, Frau Müller"}' \
  http://127.0.0.1:8000/api/v1/audio/transcriptions    # → 202 job, result: output.json
```

The upload is decoded once, by the one FFmpeg demuxer its declared type allows and from its
first audio stream only, to 16 kHz mono WAV — the original is not kept. It is limited to
`MEDIA_MAX_AUDIO_UPLOAD_BYTES` (1 GiB) and `MEDIA_MAX_AUDIO_SECONDS` (4 h); decoding stops at
the limit. A job cuts the recording at pauses into windows of at most 30 s, skips windows that
are silence throughout (Whisper invents text for silence), transcribes them in batches with
progress and cancellation between batches, and puts every segment on one timeline in seconds
from the start.

Fields: `audio_id`, `model`, `profile`, `language` (ISO code; omitted → detected per window),
`prompt` (names and terms to bias spelling), `timestamps` (`segment`, or `word` where the model
has it), `diarize` (default `false`) and `output_format` — `json` (default: `text`, `language`,
`duration_seconds`, `segments` with `start`/`end`/`text`, and `words` for word timestamps),
`txt`, `srt` or `vtt`.

**Speakers.** With `"diarize": true` the job also runs the registry's speaker-diarization
model — `nemotron-3-diarization` (NVIDIA Nemotron-3-Diarization, OpenMDW-1.1, 0.4 GB, up to
eight speakers) — once over the whole track, in its offline mode, which cuts the audio into
30-second chunks itself and carries a speaker cache between them, so a speaker keeps their
label across hours. Its per-10-ms activity becomes speaker turns (pauses under 0.3 s closed,
blips under 0.2 s dropped); a segment takes the speaker who talks most during it, and with word
timestamps every word takes its own and the segment the speaker of most of its words' time.
Labels are `S1`, `S2`, … in order of appearance in the transcript; text with no diarized
speech nearby gets `null`. JSON adds `speakers` and a `speaker` per segment and word, `txt` and
`srt` prefix `[S1]`, `vtt` uses `<v S1>`. Without `diarize` nothing changes. The diarizer is a
model of its own in the registry (task `speaker-diarization`, no endpoint), fetched and deleted
like the others; a diarized request without its files fails before queueing. It stays loaded
with the speech model. More than eight speakers are merged into existing labels, and several
people sharing one microphone may come out as one speaker.

| Model / profile | Weights | Timestamps | ≈ GB |
| :--- | :--- | :--- | ---: |
| whisper-large-v3-turbo **bf16** (default) | openai/whisper-large-v3-turbo, 100 languages | segment; OpenAI's temperature fallback against repetition loops | 4 |
| qwen3-asr-1.7b **bf16** | Qwen/Qwen3-ASR-1.7B-hf + Qwen3-ForcedAligner-0.6B-hf, 30 languages | word and sentence for de, en, es, fr, it, ja, ko, pt, ru, zh, yue; one segment per window otherwise | 12 |
| nemotron-3-diarization **fp32** (for `diarize`) | nvidia/Nemotron-3-Diarization `model.safetensors` | speaker per segment/word, ≤ 8 speakers | 2 |

Both load through transformers alone (`Qwen3ASRForConditionalGeneration` and
`Qwen3ASRForTokenClassification` are native in the image's transformers 5.24, as is
`Nemotron3DiarizationForAudioFrameClassification`, whose feature extractor needs librosa), from
`MEDIA_MODELS_DIR/speech/<repo name>/`. Text-to-speech is not offered: Qwen3-TTS needs its own
package, which pins transformers 4.57 and a torchaudio that has no build for this torch.

## Models, profiles and what loads them

Data-driven in [`data/models.yaml`](src/media_api/data/models.yaml): per profile the files
(path, repo, pinned revision), loader format, in-memory storage, tasks, memory estimate, LoRA.
`MEDIA_CONFIG` may add or replace models. Key layouts were checked name for name against the
real checkpoint headers (`tests/fixtures/checkpoint_keys.json.gz`).

| Model / profile | Weights | In memory | ≈ GB |
| :--- | :--- | :--- | ---: |
| qwen-image-2512 **fp8** (default) | Comfy-Org `qwen_image_2512_fp8_e4m3fn` + `qwen_2.5_vl_7b_fp8_scaled` + BF16 VAE | FP8 as stored (bit-exact), BF16 compute | 36 |
| qwen-image-2512 bf16 (quality, opt-in) | Comfy-Org BF16 transformer + text encoder | BF16 — about twice the peak memory | 64 |
| qwen-image-2512 lightning-4step (fast) | fp8 + lightx2v Qwen-Image-2512 Lightning 4-step LoRA (never the Edit LoRA) | LoRA fused, requantized per row | 36 |
| qwen-image-edit-2511 **fp8mixed** (default) | Comfy-Org `fp8mixed` | FP8 layers with their scales, BF16 layers stay BF16 | 36 |
| qwen-image-edit-2511 bf16 / lightning-4step | as above, with the dedicated Edit-2511 Lightning LoRA | | 64 / 36 |
| qwen-image-2.1 **bf16** (default) | Comfy-Org `qwen_image_2.1_bf16` (fused gate/up split on load) + `qwen3vl_8b_bf16` + official VAE | BF16; 40 steps, no CFG | 48 |
| qwen-image-2.1 turbo-8step (fast) | bf16 + Comfy-Org's Turbo LoRA (extracted from Qwen-Image-2.1-Turbo), Turbo's own 8 sigmas | LoRA fused (low-rank pairs and full norm diffs) | 48 |
| qwen-image-2.1 lightning-4step (fastest) | bf16 + lightx2v Qwen-Image-2.1 Lightning v2-RL 4-step LoRA (rank 64), its own 4 sigmas | LoRA fused | 48 |
| qwen-image-2.1 bf16-predicted (fast, close to bf16) | the bf16 files, nothing extra | BF16; 40 steps, the transformer computed at 18 of them and extrapolated at the rest | 48 |
| minimax-h3 **int8** (default) | MiniMaxAI/MiniMax-H3 diffusers BF16 | INT8 per row while streaming from disk (transformer + Qwen3-VL), BF16 video VAE, FP32 audio VAE | 86 |
| minimax-h3 turbo (fast) | int8 + larryvrh Turbo LoRA v4 (fused before quantizing), 6 steps; t2v/i2v/start-end only | | 86 |

FP8 and INT8 are *weight-only*: weights are dequantized per forward and multiplied in BF16
(`providers/quant.py`), the mechanism ComfyUI's FP8 weights already use on gfx1151. No
torchao, no bitsandbytes, no FP8 matmul. Tensors are copied out of the file mapping
(`MEDIA_DISABLE_MMAP=1`, as ComfyUI's `--disable-mmap`).

**Not offered.** These formats were checked and are left out of the registry
(`status: unsupported` still exists for a `MEDIA_CONFIG` entry, which then lists its reason):

- *NF4 / bitsandbytes* — no verified gfx1151 build for this ROCm torch (ROCm/TheRock#2945).
- *Qwen-Image GGUF Q4_K_M (unsloth)* — loads through diffusers' plain-PyTorch GGUF path, but its
  speed on gfx1151 was never measured; dropped as experimental.
- *Comfy-Org MiniMax-H3 `*_pruned_int8_convrot` + `qwen3vl_32b_minimax_h3_nvfp4_awq`* — the plan's
  suggested default, but the pruned transformer replaces the AdaLN MLP with a precomputed
  timestep table (`adaln_t_table`, 8-wide `adaln_proj`: diffusers reports a size mismatch), and
  INT8 ConvRot / NVFP4-AWQ are ComfyUI-only layouts. The int8 profile is the diffusers equivalent.
- *MiniMax-H3 GGUF (unsloth, pruned)* and the *Qwen2.5-VL GGUF text encoder* — ComfyUI-GGUF only.
- *Qwen-Image-Edit-2511 `int8_convrot`* — ComfyUI-only layout.
- *MiniMax-H3 Turbo for reference-to-video* — the Turbo LoRA was trained on the fl2va partition;
  lightx2v's ref2v LoRA carries `alpha: 8` metadata that conflicts with its own usage notes.

Qwen-Image-2.1 facts: one model for `text-to-image` and `image-edit` (up to ten input images;
`MEDIA_MAX_EDIT_IMAGES`, 3 by default, caps it), sides multiples of 32 up to Qwen's 2752 × 1536
(`MEDIA_MAX_WIDTH`/`MEDIA_MAX_HEIGHT`, 2048 by default, cap it), sampled without CFG unless
`guidance` > 1 with a negative prompt. Its license is the **Qwen Research License** (research
use, not commercial). The model draws RGBA: a result with transparent areas keeps its alpha
channel in PNG and WebP (JPEG composites it over white), and an uploaded image keeps its alpha
for 2.1 to edit — the other models get uploads composited over white, as before. Turbo and
Lightning sample their release's fixed schedule (`scheduler: fixed-sigmas` with the profile's
`sigmas`, no dynamic shifting): `steps` is 8 resp. 4 or omitted (`fixed_steps` in
`/api/v1/models`). Both are LoRAs rather than the distilled checkpoints, so one set of base
weights on disk serves all three profiles. The Comfy file fuses each block's SwiGLU gate and up projections into one
`gate_up` matrix (gate rows first, as diffusers' own converter reads it); the loader splits it,
and LoRAs made for that layout are split alike.

**Speed of Qwen-Image-2.1.** Two things made it slow on gfx1151, and both are handled:

- PyTorch's attention kernel (AOTriton) took more than half of each step at 2048 × 2048.
  `providers/strix_attention.py` replaces it with Triton kernels written for this GPU, about
  2.9 times as fast. They change results only by BF16 rounding. At every model load they are
  checked against PyTorch; if they fail, or on another GPU, the model runs on diffusers' own path
  and the log says so.
- MIOpen tuned every convolution of the VAE when a size was decoded for the first time. The image
  sets `MIOPEN_FIND_MODE=2`, which skips that; sizes tuned earlier keep their tuning.

`bf16-predicted` computes the first four and last two steps and every third in between
(`predict_every: 3`, `providers/step_prediction.py`); the others are extrapolated from the last
two computed ones. Composition and text hold, small details differ from `bf16`.

Seconds per image on a Ryzen AI Max+ 395 at 140 W, model loaded, text to image:

| Profile | 1024² before | 1024² now | 2048² before | 2048² now |
| :--- | ---: | ---: | ---: | ---: |
| lightning-4step | 14 | 11 | 96 | 60 |
| turbo-8step | 26 | 20 | 187 | 114 |
| bf16-predicted | – | 44 | – | 242 |
| bf16 | 125 | 100 | ≈ 890 (from the step time) | ≈ 515 (from the step time) |
| first image of a size, lightning-4step | 87 | 14 | 421 | 62 |

MiniMax-H3 facts the API enforces (from diffusers' pipeline): 24 fps only, 5–15 s with frames
snapped up to `17n+5` (124…345), sides multiples of 32 up to 1344×768 pixels, aspect 1:4–4:1,
guidance-distilled (no `guidance`, no `negative_prompt`), audio always generated jointly
(`audio:false` only drops it from the file). `steps` counts model evaluations.

## Model lifecycle

Nothing loads at startup. The first job loads its (model, profile); a job for another one
unloads it first — references dropped, `gc.collect()`, `torch.cuda.empty_cache()` — and only
then does the admission check compare the profile's estimate plus `MEDIA_MEMORY_RESERVE_GB`
with free memory (`MemAvailable`, which on Strix Halo is the GPU's memory too). If llama-server
or another GPU container holds the memory, the job fails with `insufficient_memory` instead of the box
swapping. MiniMax-H3 keeps one transformer partition resident and swaps it for ref2va.

## Security model

- The key is compared in constant time (SHA-256 digests), never logged, stored or echoed;
  failed attempts are throttled per client (429).
- Playground login exchanges the API key for a random server-side session: an `HttpOnly`,
  `SameSite=Strict` cookie with an HMAC-signed id — no key material. Logout and restarts end
  sessions. LAN login is permitted from another origin; the key is required to create the session.
  Any remote use requires a TLS reverse proxy and `MEDIA_COOKIE_SECURE=1`.
- Cookie-authenticated state changes need the session's CSRF token (`X-CSRF-Token`) and a
  same-origin `Origin`. The playground itself and its script are behind the login.
- Uploads: request and re-encoded PNG size caps, pixel limits, atomic aggregate count/byte quotas,
  and a minimum-free-disk reserve; content is sniffed against the declared type (PNG/JPEG/WebP
  only, no animation), then re-encoded to PNG. Incomplete file/metadata pairs are removed at
  startup and unreferenced uploads expire with job retention. Ids are server-generated and
  pattern-checked; every path is confined to its directory.
- Results are served only by authenticated routes; no static output directory. No CORS unless
  `MEDIA_CORS_ORIGINS` lists explicit origins (credentials never allowed). Strict CSP.
- The appliance runs the container on rootful Podman, like its llama.cpp containers;
  it always gets `--cap-drop=all` and `--security-opt=no-new-privileges`, only `/data` is writable
  and models are mounted read-only. ROCm currently requires `seccomp=unconfined` — a documented
  residual risk that, rootful, would make an escape root on the host; hence port 8000 stays on
  loopback or goes to known sources only.

## Configuration

Environment (all in [`.env.example`](.env.example)): `MEDIA_API_KEY` (or `…_FILE`),
`MEDIA_SESSION_SECRET` (else derived from the key), `MEDIA_CONFIG`, `MEDIA_MODELS_DIR`,
`MEDIA_OUTPUT_DIR`, `MEDIA_UPLOAD_DIR`, `MEDIA_STATE_DIR`, `MEDIA_HOST`, `MEDIA_PORT` (8000),
`MEDIA_BACKEND=real|mock`, `MEDIA_ALLOW_DOWNLOADS`, `MEDIA_DEVICE`, `MEDIA_MEMORY_CHECK`,
`MEDIA_MEMORY_RESERVE_GB`, and the limits `MEDIA_MAX_UPLOAD_BYTES`,
`MEDIA_MAX_ENCODED_UPLOAD_BYTES`, `MEDIA_MAX_UPLOAD_COUNT`, `MEDIA_MAX_TOTAL_UPLOAD_BYTES`,
`MEDIA_MIN_FREE_DISK_BYTES`, `MEDIA_MAX_AUDIO_UPLOAD_BYTES`, `MEDIA_MAX_AUDIO_SECONDS`,
`MEDIA_MAX_QUEUED_JOBS`,
`MEDIA_MAX_PROMPT_CHARS`, `MEDIA_MAX_WIDTH/HEIGHT`, `MEDIA_MAX_FRAMES`, `MEDIA_MAX_STEPS`,
`MEDIA_RESULT_TTL_HOURS`, `MEDIA_MAX_RETAINED_JOBS`. The YAML file takes the same settings
under `server:`, `paths:`, `security:`, `limits:` plus `models:`; secrets in it are refused.

## Development

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements/dev.txt && pip install -e .
pytest && ruff check src tests && ruff format --check src tests && mypy
```

`MEDIA_BACKEND=mock` runs the whole service without torch or a GPU (deterministic output).
`tests/test_real_adapters.py` checks the real adapters on CPU when torch, torchvision and
`requirements/inference.txt` are installed; with
`MEDIA_TEST_TINY_H3=<dir of hf-internal-testing/tiny-minimax-h3-modular-pipe>` (44 MB of random
test weights) both providers run end to end through diffusers.

Container build: `./build.sh [--cpu-torch]`. CI: *Build & Publish Media API* (on a push to `main` that changes the Dockerfile, requirements,
`pyproject.toml` or `src/`, or by hand) runs
the tests, builds and pushes `:media-api` and `:media-api_<timestamp>`. There is no container
check in CI — the runner has no GPU, so the image is checked on the Strix Halo box itself.

**Not verified by the tests:** real inference on gfx1151. Loaders, key layouts and both pipelines
are exercised on CPU with random weights; speed and output quality need a run on a Strix Halo box.
