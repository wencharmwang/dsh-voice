# `dsh-voice`

Voice input for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`).

A single dual-face plugin that brings local, private speech-to-text to both the
Web UI and the TUI:

- **Host half** — a `ctx.stt` service backed by an ONNX Whisper model
  (`@huggingface/transformers` + `onnxruntime-node`), plus the HTTP routes the
  browser mic button posts to.
- **Browser half** — a microphone button in the composer (`exports["./client"]`).

No external binaries are required: the ONNX runtime ships as a prebuilt native
addon per platform, and the model is a quantized Whisper ONNX downloaded from
the Hugging Face Hub on first use. Microphone *recording* in the TUI still
needs a system recorder (ffmpeg / sox / arecord); web voice records in the
browser and needs nothing extra.

## Install

`dsh-voice` is a bundle you add to a `dsh` profile. From npm:

```sh
dsh plugin --profile web add dsh-voice
```

Or straight from this repository (pnpm runs the `prepare` build on install):

```sh
dsh plugin --profile web add github:wencharmwang/dsh-voice
```

> pnpm ≥10 refuses to run a git dependency's `prepare` script until it is
> allowlisted. If the first `add` fails, copy the printed package key into the
> profile's `pnpm-workspace.yaml` under `allowBuilds` and re-run the add.

The bundle declares its own `cordis.patch.yml`, so `dsh plugin add` both
installs the package and activates the `voice` row. For a manual profile you
can declare the row yourself in `~/.dsh/profiles/web/cordis.patch.yml`:

```yaml
- insert:
    - id: voice
      name: dsh-voice
```

## Configuration

All fields are optional. Configure them either on the bundle row, or — once the
`voice` row exists — by patching it by `id` in the profile's `cordis.patch.yml`:

```yaml
- id: voice
  config:
    model: onnx-community/whisper-medium  # a Hugging Face Whisper ONNX id | a local dir
    language: auto                       # 'auto' | 'zh' | 'en' | ...
    dtype: q8                            # 'q8' | 'fp32' | 'q4'
    dir: ''                              # model cache + recordings dir; empty = ~/.dsh/voice
```

The effective model is resolved in two layers:

1. **Schema default** — `onnx-community/whisper-medium` (q8, downloaded on first use).
2. **cordis.patch.yml** — the plugin's `model` config overrides the default per deployment.

Switching models downloads the new one on first use after the switch; the
superseded pipeline is disposed once no transcription is using it.

## Service API (`ctx.stt`)

```ts
interface SttService {
  /** Readiness + effective model id, without loading or downloading anything. */
  status(): { ready: boolean; preloading: boolean; model: string }
  /** Ensure the effective model is downloaded and loaded. */
  ensureModel(onProgress?: (done: number, total?: number) => void): Promise<string>
  /** Transcribe audio input to text. */
  transcribe(
    input: string | Buffer | Float32Array,
    options?: { language?: string; signal?: AbortSignal; format?: string },
  ): Promise<string>
  /** Record from the microphone to a WAV file (TUI only). */
  startRecording(): { readonly path: string; stop(): Promise<string>; cancel(): Promise<void> }
}
```

`transcribe` accepts a `Float32Array` (16 kHz mono), a `Buffer` of PCM/WAV
bytes, or a path to a WAV file. Use `format` to hint the byte layout:
`pcm16` (default), `f32`, or `wav`.

## HTTP routes (web)

| Route | Method | Description |
| --- | --- | --- |
| `/voice/transcribe` | `POST` | Buffer the uploaded audio and return the transcript as `{ "text": "…" }`. Optional `?lang=<iso>` pins the language. |
| `/voice/status` | `GET` | `{ "ready": true }` when the model is loaded. |

The browser mic button records, decodes to 16 kHz mono PCM in the browser, and
`POST`s it as `audio/l16;rate=16000`.

## Models

| id | approx. size | notes |
| --- | --- | --- |
| `onnx-community/whisper-small` | ~250 MB | lighter option |
| `onnx-community/whisper-medium` | ~0.8 GB | q8, the default |
| `onnx-community/whisper-large-v3` | ~1.6 GB | |

Models are cached under `~/.dsh/voice/models` after the first download.

## Developing

This plugin is a self-contained bundle — it builds independently with
`pnpm install && pnpm run build` (no monorepo checkout required). The `prepare`
script runs the same build on git/tarball installs. See
[PUBLISHING.md](PUBLISHING.md) for how to publish it to the `dsh-plugin`
community.

## License

[MIT](LICENSE)
