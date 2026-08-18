# `@deepseek-ai/dsh-voice`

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

```sh
npm install @deepseek-ai/dsh-voice
# or
pnpm add @deepseek-ai/dsh-voice
```

The package must be composed into a `dsh` deployment. In `cordis.yml`:

```yaml
plugins:
  '@deepseek-ai/dsh-voice': {}
```

Or in a profile's `cordis.patch.yml` (the web-app / tui bundles ship it by
default as the `voice` row):

```yaml
- id: voice
  name: '@deepseek-ai/dsh-voice'
```

## Configuration

All fields are optional and default to the values below. The same schema backs
the `voice` settings namespace, so a per-user override is available in the web
settings page.

```yaml
plugins:
  '@deepseek-ai/dsh-voice':
    model: onnx-community/whisper-small  # a Hugging Face Whisper ONNX id | a local dir
    language: auto                       # 'auto' | 'zh' | 'en' | ...
    dtype: q8                            # 'q8' | 'fp32' | 'q4'
    dir: ''                              # model cache + recordings dir; empty = <dshHome>/voice
```

The effective model is resolved in three layers:

1. **Schema default** — `onnx-community/whisper-small` (q8, downloaded on first use).
2. **cordis.yml** — the plugin's `model` entry overrides the default per deployment.
3. **Settings** — the `voice` settings namespace overrides both per user.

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

## Settings

The web settings page exposes a **Voice** card that edits the `model` field of
the `voice` namespace (the `@deepseek-ai/dsh-client-ui-settings-plugins` card).
Presets: `onnx-community/whisper-small`, `onnx-community/whisper-medium`,
`onnx-community/whisper-large-v3`.

## Models

| id | approx. size | notes |
| --- | --- | --- |
| `onnx-community/whisper-small` | ~250 MB | q8, the default |
| `onnx-community/whisper-medium` | ~0.8 GB | |
| `onnx-community/whisper-large-v3` | ~1.6 GB | |

Models are cached under `<dshHome>/voice/models` after the first download.

## Developing

This plugin is developed inside the
[`deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) monorepo
(at `packages/voice/dsh-voice`); this repository is the published mirror. See
[PUBLISHING.md](PUBLISHING.md) for how it is extracted and rebuilt, and how to
publish it to the `dsh-plugin` community.

## License

[MIT](LICENSE)
