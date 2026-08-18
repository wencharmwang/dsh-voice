/**
 * Voice plugin, host half. Provides the local speech-to-text service
 * (`ctx.stt`) backed by an ONNX Whisper model running through
 * `@huggingface/transformers` + `onnxruntime-node`, plus the HTTP routes the
 * browser mic button talks to (`POST /voice/transcribe`, `GET /voice/status`).
 * The browser half ships via `exports["./client"]`.
 *
 * There is no external binary requirement: npm installs the ONNX runtime
 * prebuilt native addon per-platform and audio is decoded to 16 kHz mono
 * float32 PCM in-process (no ffmpeg). The model is a quantized Whisper ONNX
 * downloaded from the Hugging Face Hub on first use.
 *
 * The effective model is configurable in three layers: the schema default is
 * `onnx-community/whisper-small`, the plugin's cordis.yml `model` entry
 * overrides it per deployment, and the `voice` settings namespace (the web
 * settings page) overrides both per user. Switching models downloads the new
 * one on first use after the switch; the superseded pipeline is disposed once
 * no transcription is using it.
 *
 * Microphone recording (for the TUI) still needs a system recorder — ffmpeg,
 * sox, or arecord — because Node has no portable way to capture an audio
 * input device; the transcription path itself is dependency-free.
 *
 * @module @deepseek-ai/dsh-voice
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, mkdirSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
// Type-only: pulls the web-server Context merge (ctx.webServer) this package's
// transcription routes register against.
import type {} from '@deepseek-ai/dsh-host-webserver'
import { pipeline, type AutomaticSpeechRecognitionPipeline, type AutomaticSpeechRecognitionOutput, type DataType } from '@huggingface/transformers'

declare module '@deepseek-ai/cordis' {
  interface Context {
    stt: SttService
  }
}

/**
 * Default model: a quantized whisper-small ONNX from the Hugging Face Hub,
 * downloaded into `<dir>/models` on first use. Use any other Whisper ONNX id
 * (e.g. `onnx-community/whisper-medium`) or a local model directory instead.
 */
export const DEFAULT_MODEL = 'onnx-community/whisper-small'

/** The settings namespace this service's effective configuration lives under. */
export const SETTINGS_NS = settingsNamespace('voice')

/** Default transcription language (`auto` lets the model detect it). */
const DEFAULT_LANGUAGE = 'auto'
/** Default ONNX quantization (`q8` = 8-bit, fast on CPU). */
const DEFAULT_DTYPE = 'q8'
/** Grace window for a recorder to finalize its WAV header after SIGINT. */
const RECORDING_STOP_GRACE_MS = 5_000

/**
 * Readiness status of the local STT service. The model is lazy-loaded on the
 * first {@link SttService.transcribe} call; `ready` flips to `true` once that
 * load (which for remote models also downloads them) has succeeded, and back
 * to `false` when a settings change supersedes the loaded model.
 */
export interface SttStatus {
    /** Whether the model is loaded and the service can transcribe right now. */
    ready: boolean
    /** A new model is downloading in the background; the current model still works. */
    preloading: boolean
    /** The effective model id in use (a Hugging Face id or a local path). */
    model: string
  }

/** Per-call overrides for {@link SttService.transcribe}. */
export interface TranscribeOptions {
  /** Override the configured `language`; `auto` lets the model detect it. */
  language?: string
  /**
   * Accepted for API compatibility but not yet implemented: ONNX inference
   * runs in-process and cannot be aborted mid-run.
   */
  signal?: AbortSignal
  /**
   * Format hint for `Buffer` input: `pcm16`/`s16`/`l16` (16-bit little-endian
   * PCM, the default), `f32`/`float32` (32-bit float PCM), or `wav`.
   */
  format?: string
}

/**
 * One microphone recording in progress. The WAV file is written under the
 * service data directory and finalized when the session is stopped.
 */
export interface RecordingSession {
  /** Absolute path of the WAV file being written. */
  readonly path: string
  /**
   * Stop capture, wait for the recorder to finalize the WAV header, and
   * resolve the recording path.
   * @returns the finalized WAV path.
   */
  stop(): Promise<string>
  /** Kill the recorder and delete the partial recording file. */
  cancel(): Promise<void>
}

/**
 * Plugin config for the local STT service. Every field is optional and
 * defaults to the value described below; Schemastery fills the defaults when
 * the plugin loads, and the constructor applies the same defaults for
 * programmatic construction. The same schema backs the `voice` settings
 * namespace, so cordis.yml supplies the composition layer and the user
 * settings document overrides it.
 */
export interface Config {
  /**
   * Model to transcribe with: a Hugging Face Whisper ONNX id (e.g.
   * `onnx-community/whisper-small`), or a local model directory path. The
   * default downloads `onnx-community/whisper-small` on first use.
   */
  model?: string
  /** Transcription language; `auto` detects per utterance, `zh`/`en`/… pins it. */
  language?: string
  /** ONNX quantization: `q8` (fast), `fp32` (max accuracy), `q4` (fastest). */
  dtype?: string
  /** Data dir for the model cache and recordings; empty = `<dshHome>/voice`. */
  dir?: string
}

/** A resolved recorder command and its argument list (wav path already baked in). */
interface RecorderSpec {
  command: string
  args: string[]
}

/** One pipeline load in flight or completed, keyed by the model source and dtype. */
interface ActiveLoad {
  /** Identity of the load: the resolved source and the dtype it was built with. */
  key: string
  /** The load itself; resolves to the ready pipeline. */
  promise: Promise<AutomaticSpeechRecognitionPipeline>
  /** The ready pipeline once the promise settles; unset while loading. */
  pipe?: AutomaticSpeechRecognitionPipeline
}

/** Message explaining how to install a microphone recorder (TUI voice only). */
function recorderInstallMessage(): string {
  return 'dsh-voice: no audio recorder available for microphone capture (web voice does not need one). Install one of:\n'
    + '  - macOS: brew install ffmpeg (uses AVFoundation ":default"), or brew install sox\n'
    + '  - Linux: arecord (alsa-utils), or ffmpeg with PulseAudio'
}

/**
 * Decode a 16-bit PCM WAV buffer to a 16 kHz mono float32 sample array.
 * Handles mono/stereo and arbitrary sample rates (linear resample); 8-bit and
 * IEEE-float WAV are also accepted.
 * @param buf - the raw WAV file bytes.
 * @returns a 16 kHz mono float32 array in [-1, 1].
 */
function wavToFloat32(buf: Buffer): Float32Array {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('dsh-voice: not a WAV file')
  }
  let offset = 12
  let format = 1
  let channels = 1
  let sampleRate = 16000
  let bitsPerSample = 16
  let dataOffset = -1
  let dataLength = 0
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      format = buf.readUInt16LE(body)
      channels = buf.readUInt16LE(body + 2)
      sampleRate = buf.readUInt32LE(body + 4)
      bitsPerSample = buf.readUInt16LE(body + 14)
    } else if (id === 'data') {
      dataOffset = body
      dataLength = size
    }
    offset = body + size + (size % 2)
  }
  if (dataOffset < 0) throw new Error('dsh-voice: WAV has no data chunk')

  const bytesPerSample = bitsPerSample / 8
  const frameCount = Math.floor(dataLength / (channels * bytesPerSample))
  const src = new Float32Array(frameCount)
  for (let i = 0; i < frameCount; i++) {
    let sum = 0
    for (let c = 0; c < channels; c++) {
      const at = dataOffset + (i * channels + c) * bytesPerSample
      if (format === 3 && bitsPerSample === 32) {
        sum += buf.readFloatLE(at)
      } else if (bitsPerSample === 16) {
        sum += buf.readInt16LE(at) / 32768
      } else if (bitsPerSample === 8) {
        sum += (buf.readUInt8(at) - 128) / 128
      }
    }
    src[i] = channels > 0 ? sum / channels : 0
  }
  return resampleTo16k(src, sampleRate)
}

/** Linear-resample a mono float32 array to 16 kHz. */
function resampleTo16k(src: Float32Array, sampleRate: number): Float32Array {
  if (sampleRate === 16000) return src
  if (sampleRate <= 0) throw new Error('dsh-voice: invalid WAV sample rate')
  const ratio = 16000 / sampleRate
  const outLength = Math.max(1, Math.floor(src.length * ratio))
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const pos = i / ratio
    const base = Math.floor(pos)
    const frac = pos - base
    const a = src[Math.min(base, src.length - 1)] ?? 0
    const b = src[Math.min(base + 1, src.length - 1)] ?? 0
    out[i] = a + (b - a) * frac
  }
  return out
}

/**
 * Local speech-to-text service. Load as a plugin; it registers as `ctx.stt`.
 * One instance per context (loading a second throws, which is cordis' standard
 * duplicate-service behavior).
 */
export class SttService extends Service {
  /** Plugin config schema; every field defaults, so the whole config is optional. */
  static Config: z<Config> = z.object({
    model: z.string().default(DEFAULT_MODEL),
    language: z.string().default(DEFAULT_LANGUAGE),
    dtype: z.string().default(DEFAULT_DTYPE),
    dir: z.string().default(''),
  })

  /** Live transcription count per pipeline; a superseded pipeline waits for its users. */
  private static readonly pipelineUsers = new WeakMap<AutomaticSpeechRecognitionPipeline, number>()

  /** Pipelines already released, so a second release attempt stays a no-op. */
  private static readonly releasedPipelines = new WeakSet<AutomaticSpeechRecognitionPipeline>()

  private readonly dir: string
  /** Authoritative config source: the settings scope while attached, the composition entry otherwise. */
  private source: () => Config
  /** The pipeline currently answering transcriptions. */
  private active: ActiveLoad | undefined
  /** A pipeline being loaded in the background; promoted to active when ready. */
  private preloading: ActiveLoad | undefined
  private loaded = false

  /** Read the current `active` slot for callers that reassign it themselves. */
  private takeActiveForReplacement(): ActiveLoad | undefined {
    return this.active
  }

  /** Create and register the STT service, resolving config defaults once. */
  constructor(ctx: Context, public config: Config) {
    super(ctx, 'stt')
    const dir = config.dir ?? ''
    this.dir = resolve(dir.length > 0 ? dir : join(resolveDshHome(), 'voice'))
    this.source = () => config
    installSettingsSection(ctx, SETTINGS_NS, SttService.Config, config, {
      setSource: (source) => {
        this.source = source
      },
      onChange: () => {
        this.startPreload()
      },
    })
  }

  /**
   * Report the current readiness without loading or downloading anything.
   * @returns the current STT status.
   */
  status(): SttStatus {
    const config = this.source()
    return { ready: this.loaded, preloading: this.preloading !== undefined, model: config.model ?? DEFAULT_MODEL }
  }

  /**
   * Ensure the effective model is downloaded and the pipeline is loaded. A
   * model not yet cached downloads its ONNX weights (cached under
   * `<dir>/models`) on first use.
   * @param onProgress - optional callback invoked as a model downloads.
   * @returns the effective model id.
   */
  async ensureModel(onProgress?: (downloadedBytes: number, totalBytes?: number) => void): Promise<string> {
    await this.acquirePipeline(onProgress)
    return (this.source().model ?? DEFAULT_MODEL)
  }

  /**
   * Transcribe audio input to text. A settings change landing while this call
   * runs lets the call finish on the model it acquired; the next call uses the
   * new one.
   * @param input - a Float32Array (16 kHz mono), a Buffer of PCM/WAV bytes, or
   * a path to a WAV file.
   * @param options - per-call language override, format hint, and (no-op) signal.
   * @returns the trimmed transcription text.
   */
  async transcribe(input: string | Buffer | Float32Array, options?: TranscribeOptions): Promise<string> {
    const transcriber = await this.acquirePipeline()
    const users = SttService.pipelineUsers.get(transcriber) ?? 0
    SttService.pipelineUsers.set(transcriber, users + 1)
    try {
      const samples = await this.toSamples(input, options?.format)
      const language = options?.language ?? this.source().language
      const callOptions: { task: string; language?: string } = { task: 'transcribe' }
      if (language !== undefined && language !== '' && language !== 'auto') callOptions.language = language
      const result = await transcriber(samples, callOptions)
      const outputs: AutomaticSpeechRecognitionOutput[] = Array.isArray(result) ? result : [result]
      return outputs.map(output => (typeof output?.text === 'string' ? output.text : '')).join('').trim()
    } finally {
      const remaining = (SttService.pipelineUsers.get(transcriber) ?? 1) - 1
      if (remaining <= 0) {
        SttService.pipelineUsers.delete(transcriber)
        if (this.active?.pipe !== transcriber) void this.disposeQuietly(transcriber)
      } else {
        SttService.pipelineUsers.set(transcriber, remaining)
      }
    }
  }

  /**
   * Start recording from the microphone to a WAV file under `<dir>/recordings/`.
   * The recorder is chosen by platform: AVFoundation via ffmpeg (or sox) on
   * macOS, ALSA `arecord` (or PulseAudio via ffmpeg) on Linux. Windows is not
   * supported yet. Only the TUI needs this — web voice records in the browser.
   * @returns a live recording session.
   * @throws when no recorder is available (with per-platform install guidance).
   */
  startRecording(): RecordingSession {
    if (process.platform === 'win32') {
      throw new Error('dsh-voice: microphone recording is not supported on Windows yet; '
        + 'use ctx.stt.transcribe() with pre-recorded audio instead')
    }
    const recordingsDir = join(this.dir, 'recordings')
    mkdirSync(recordingsDir, { recursive: true })
    const wavPath = join(recordingsDir, `rec-${randomBytes(6).toString('hex')}.wav`)
    const recorder = this.pickRecorder(wavPath)
    if (recorder === undefined) throw new Error(recorderInstallMessage())

    const child = spawn(recorder.command, recorder.args, { stdio: 'ignore' })
    const state: { spawnError: Error | undefined } = { spawnError: undefined }
    child.on('error', (error: Error) => {
      state.spawnError = error
    })

    return {
      path: wavPath,
      stop: async () => {
        if (state.spawnError !== undefined) throw state.spawnError
        await this.signalAndWait(child, 'SIGINT', RECORDING_STOP_GRACE_MS)
        return wavPath
      },
      cancel: async () => {
        if (state.spawnError !== undefined) {
          await rm(wavPath, { force: true }).catch(() => undefined)
          return
        }
        child.kill('SIGKILL')
        await this.waitForClose(child)
        await rm(wavPath, { force: true }).catch(() => undefined)
      },
    }
  }

  /** Effective model identity: the resolved source and dtype joined as one key. */
  private currentKey(): string {
    const config = this.source()
    return `${config.model ?? DEFAULT_MODEL}\u0000${config.dtype ?? DEFAULT_DTYPE}`
  }

  /**
   * Start loading the effective model in the background. The current pipeline
   * stays active and answers transcriptions immediately; when the new one is
   * ready it replaces the old one, which is disposed once no call is using it.
   * A settings save triggers this so the download starts right away, not on
   * the next voice input.
   */
  private startPreload(): void {
    const key = this.currentKey()
    if (this.active?.key === key) return
    if (this.preloading?.key === key) return
    console.error('[stt] startPreload: key=%s, active=%s, preloading=%s',
      key, this.active?.key ?? 'none', this.preloading?.key ?? 'none')
    const promise = this.loadPipelineForKey()
    const entry: ActiveLoad = { key, promise }
    this.preloading = entry
    void promise.then((transcriber) => {
      if (this.preloading !== entry) return
      entry.pipe = transcriber
      const old = this.active
      this.active = entry
      this.preloading = undefined
      this.loaded = true
      if (old !== undefined) this.releaseWhenIdle(old.promise)
    }).catch(() => {
      if (this.preloading === entry) this.preloading = undefined
    })
  }

  /**
   * Return the pipeline for the effective key, loading it on first demand.
   * While a background preload is in progress the current pipeline answers
   * immediately; when the preload finishes the next call uses the new model
   * with no gap.
   */
  private acquirePipeline(onProgress?: (downloadedBytes: number, totalBytes?: number) => void): Promise<AutomaticSpeechRecognitionPipeline> {
    const key = this.currentKey()
    console.error('[stt] acquirePipeline: key=%s, active.key=%s, active=%s, preloading.key=%s',
      key, this.active?.key ?? 'none', this.active !== undefined, this.preloading?.key ?? 'none')
    if (this.active?.key === key) return this.active.promise
    // A preload is in progress — keep using the current model so the caller
    // never waits for a download. The preload will promote to active when ready.
    if (this.active !== undefined) return this.active.promise
    if (this.preloading?.key === key) return this.preloading.promise
    // No pipeline matches — load synchronously (first use, or preload failed).
    // The early returns above narrowed `this.active` to `undefined` in TS's
    // view; capture via a method so the narrowing cannot leak into the
    // release step below.
    this.preloading = undefined
    this.loaded = false
    const superseded = this.takeActiveForReplacement()
    const promise = this.loadPipelineForKey(onProgress)
    const entry: ActiveLoad = { key, promise }
    this.active = entry
    if (superseded !== undefined) this.releaseWhenIdle(superseded.promise)
    void promise.then((transcriber) => {
      if (this.active === entry) {
        entry.pipe = transcriber
        this.loaded = true
      }
    }).catch(() => {
      // The load's error belongs to the caller awaiting this promise; nothing
      // here owns a resource that failed to build.
    })
    return promise
  }

  /** Build the ONNX Whisper pipeline for the effective key, downloading the model on first use. */
  private async loadPipelineForKey(
    onProgress?: (downloadedBytes: number, totalBytes?: number) => void,
  ): Promise<AutomaticSpeechRecognitionPipeline> {
    const config = this.source()
    const model = config.model ?? DEFAULT_MODEL
    const options: {
      dtype: DataType
      cache_dir: string
      progress_callback?: (info: { status: string; loaded?: number; total?: number }) => void
    } = {
      dtype: (config.dtype ?? DEFAULT_DTYPE) as DataType,
      cache_dir: join(this.dir, 'models'),
    }
    if (onProgress !== undefined) {
      options.progress_callback = (info) => {
        if (info.status === 'progress' && typeof info.loaded === 'number' && typeof info.total === 'number') {
          onProgress(info.loaded, info.total)
        }
      }
    }
    const transcriber = await pipeline('automatic-speech-recognition', model, options)
    return transcriber
  }

  /** Dispose a superseded pipeline once no transcription is holding it. */
  private releaseWhenIdle(promise: Promise<AutomaticSpeechRecognitionPipeline>): void {
    void promise.then((transcriber) => {
      if ((SttService.pipelineUsers.get(transcriber) ?? 0) === 0) void this.disposeQuietly(transcriber)
    }).catch(() => {
      // A failed load builds nothing to release; its error belongs to the caller.
    })
  }

  /** Release an ONNX pipeline exactly once; a partial release throws and is ignored. */
  private async disposeQuietly(transcriber: AutomaticSpeechRecognitionPipeline): Promise<void> {
    if (SttService.releasedPipelines.has(transcriber)) return
    SttService.releasedPipelines.add(transcriber)
    try {
      await transcriber.dispose()
    } catch {
      // Release failures on a partially-built session are not actionable: the
      // pipeline is already unusable and no caller can reach it anymore.
    }
  }

  /** Convert a transcribe input to a 16 kHz mono float32 array. */
  private async toSamples(input: string | Buffer | Float32Array, format?: string): Promise<Float32Array> {
    if (input instanceof Float32Array) return input
    if (typeof input === 'string') {
      const buffer = await readFile(input)
      return input.toLowerCase().endsWith('.wav') || format === 'wav'
        ? wavToFloat32(buffer)
        : pcmToFloat32(buffer, 'pcm16')
    }
    if (format === 'wav') return wavToFloat32(input)
    return pcmToFloat32(input, format)
  }

  /** Pick the platform recorder for a WAV path (TUI microphone capture). */
  private pickRecorder(wavPath: string): RecorderSpec | undefined {
    if (process.platform === 'darwin') {
      const ffmpeg = this.findOnPath('ffmpeg')
      if (ffmpeg !== undefined) {
        return {
          command: ffmpeg,
          args: ['-f', 'avfoundation', '-i', ':default', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath],
        }
      }
      const sox = this.findOnPath('sox')
      if (sox !== undefined) {
        return { command: sox, args: ['rec', wavPath, 'rate', '16000', 'channels', '1'] }
      }
      return undefined
    }
    const arecord = this.findOnPath('arecord')
    if (arecord !== undefined) {
      return { command: arecord, args: ['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', wavPath] }
    }
    const ffmpeg = this.findOnPath('ffmpeg')
    if (ffmpeg !== undefined) {
      return {
        command: ffmpeg,
        args: ['-f', 'pulse', '-i', 'default', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath],
      }
    }
    return undefined
  }

  /** Scan `$PATH` for an executable name using `fs.accessSync(X_OK)`. */
  private findOnPath(name: string): string | undefined {
    const pathVar = process.env.PATH ?? ''
    const separator = process.platform === 'win32' ? ';' : ':'
    for (const dir of pathVar.split(separator)) {
      if (dir.length === 0) continue
      const candidate = join(dir, name)
      if (this.isExecutable(candidate)) return candidate
    }
    return undefined
  }

  /** Whether a path exists and is executable. */
  private isExecutable(path: string): boolean {
    try {
      accessSync(path, constants.X_OK)
      return true
    } catch {
      return false
    }
  }

  /**
   * Send `signal` to a live child and wait for it to exit, escalating to
   * SIGKILL after `graceMs` so recorders finalize their WAV header.
   * @param child - the recorder process.
   * @param signal - the signal to send first (SIGINT).
   * @param graceMs - how long to wait before SIGKILL.
   * @returns nothing, once the process has exited.
   */
  private signalAndWait(child: ChildProcess, signal: NodeJS.Signals, graceMs: number): Promise<void> {
    return new Promise<void>((resolvePromise) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolvePromise()
        return
      }
      let settled = false
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, graceMs)
      const settle = (): void => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolvePromise()
      }
      child.once('close', settle)
      child.once('error', settle)
      child.kill(signal)
    })
  }

  /**
   * Wait for a child process to close (after SIGKILL during cancellation).
   * @param child - the process to wait on.
   * @returns nothing, once the process has exited.
   */
  private waitForClose(child: ChildProcess): Promise<void> {
    return new Promise<void>((resolvePromise) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolvePromise()
        return
      }
      child.once('close', () => resolvePromise())
      child.once('error', () => resolvePromise())
    })
  }
}

/** Convert a PCM byte buffer to a 16 kHz mono float32 array. */
function pcmToFloat32(buffer: Buffer, format?: string): Float32Array {
  const fmt = (format ?? 'pcm16').toLowerCase()
  if (fmt === 'f32' || fmt === 'float32') {
    const count = Math.floor(buffer.length / 4)
    const out = new Float32Array(count)
    for (let i = 0; i < count; i++) out[i] = buffer.readFloatLE(i * 4)
    return out
  }
  const count = Math.floor(buffer.length / 2)
  const out = new Float32Array(count)
  for (let i = 0; i < count; i++) out[i] = buffer.readInt16LE(i * 2) / 32768
  return out
}

/** Hard cap on the uploaded recording, sized well above any sane voice memo. */
const MAX_BODY_BYTES = 25 * 1024 * 1024

/** Map a request Content-Type header to the audio format the stt service decodes. */
function audioFormat(contentType: string | undefined): string {
  const mime = (contentType ?? '').split(';')[0]?.trim().toLowerCase()
  switch (mime) {
    case 'audio/l16':
    case 'audio/raw':
    case 'application/octet-stream':
      return 'pcm16'
    case 'audio/mp4':
    case 'audio/x-m4a':
    case 'audio/mp4a-latm':
      return 'mp4'
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return 'wav'
    default:
      return 'pcm16'
  }
}

/** Languages the browser may request; anything else falls back to the service default. */
const LANGUAGES = new Set(['zh', 'en', 'auto', 'ja', 'ko', 'fr', 'de', 'es', 'ru'])

/**
 * Read the `lang` query parameter from a request URL.
 * @param url - the request URL (may be undefined).
 * @returns the requested language when it is a supported ISO code, else undefined.
 */
function requestedLanguage(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  const index = url.indexOf('?')
  if (index === -1) return undefined
  const query = new URLSearchParams(url.slice(index))
  const lang = query.get('lang')
  return lang !== null && LANGUAGES.has(lang) ? lang : undefined
}

/** Write a JSON response with the shared content-type header. */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * Mount the voice plugin: provide the `stt` service, then — only where a web
 * server exists — register the HTTP routes the browser mic button posts to.
 * The `stt` service itself needs no web server, so TUI-only deployments still
 * get it; the routes are wired through `inject` so their absence degrades to
 * "no routes" instead of blocking the service.
 * @param ctx - host context.
 * @param config - the plugin config, resolved by {@link SttService.Config}.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.plugin(SttService, config)
  ctx.inject(['webServer', 'stt'], (sctx) => {
    sctx.effect(() => sctx.webServer.register({
      kind: 'exact',
      path: '/voice/transcribe',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' })
          res.end(JSON.stringify({ error: 'method not allowed' }))
          return
        }
        const declared = req.headers['content-length']
        if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) {
          res.writeHead(413, { connection: 'close' })
          res.end()
          req.destroy()
          return
        }
        const chunks: Buffer[] = []
        let received = 0
        for await (const chunk of req) {
          const buffer = chunk as Buffer
          received += buffer.byteLength
          if (received > MAX_BODY_BYTES) {
            res.writeHead(413, { connection: 'close' })
            res.end()
            req.destroy()
            return
          }
          chunks.push(buffer)
        }
        try {
          const language = requestedLanguage(req.url)
          const text = await sctx.stt.transcribe(Buffer.concat(chunks), {
            format: audioFormat(req.headers['content-type']),
            ...(language === undefined ? {} : { language }),
          })
          sendJson(res, 200, { text })
        } catch (error) {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }))
    sctx.effect(() => sctx.webServer.register({
      kind: 'exact',
      path: '/voice/status',
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'content-type': 'application/json', allow: 'GET' })
          res.end(JSON.stringify({ error: 'method not allowed' }))
          return
        }
        sendJson(res, 200, { ready: sctx.stt.status().ready })
      },
    }))
  })
}
