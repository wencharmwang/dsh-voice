/**
 * MicButton: the composer's voice-input control. Records from the microphone
 * via MediaRecorder, POSTs the blob to /voice/transcribe, and inserts the
 * transcript into the draft (or copies it when no draft write path is
 * present). All policy lives here — the record/stop/transcribe state machine
 * and the error surface — so composing this plugin out removes the button at
 * zero cost.
 */
import { useEffect, useRef, useState } from 'react'
import type { zh } from './locales.ts'
import css from './MicButton.module.css'

/** Minimal owner + provide share this entry reads (InputZone owner + inputActions provider). */
export interface MicButtonProps {
  /** The live input state (subset: the draft text to append to). */
  input: { draft: string }
  /** Public draft write path; absent when the provider is composed out. */
  inputActions?: { setDraft(text: string): void }
  /** Locale seat injected by the slot framework for entries declaring `locale:`. */
  t: (key: keyof typeof zh) => string
}

/** Button phase: idle mic, live recording, or awaiting the transcript. */
type Phase = 'idle' | 'recording' | 'transcribing'

/** Transient surface: a red-dot error or a plain title flash (copied). */
interface Notice {
  text: string
  kind: 'error' | 'info'
}

/** Whether the required recording APIs exist at all (no MediaRecorder / mic → nothing to render). */
const MEDIA_SUPPORTED =
  typeof window !== 'undefined'
  && typeof window.MediaRecorder !== 'undefined'
  && typeof navigator !== 'undefined'
  && navigator.mediaDevices?.getUserMedia !== undefined

/** Preferred recording container; browsers that lack it pick their own. */
const PREFERRED_MIME = 'audio/webm'

/** How long a transient notice stays visible before clearing. */
const NOTICE_MS = 5000

/** Target sample rate the host Whisper model expects. */
const TARGET_RATE = 16000

/** Mic glyph (Material Design outline, inline — no icon dependency). */
function MicGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
      <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z" />
      <path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z" />
    </svg>
  )
}

/** Linear-resample a mono float32 array to a new sample rate. */
function resample(src: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return src
  const ratio = toRate / fromRate
  const length = Math.max(1, Math.floor(src.length * ratio))
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) {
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
 * Decode a recorded blob (webm/opus or mp4/aac) to 16 kHz mono 16-bit PCM using
 * the browser's own decoder — no server-side codec conversion is needed.
 * @param blob - the recorded audio container.
 * @returns the PCM bytes as an Int16Array at 16 kHz mono.
 */
async function blobToPcm16(blob: Blob): Promise<Int16Array> {
  const arrayBuffer = await blob.arrayBuffer()
  const audioContext = new AudioContext()
  try {
    const audioBuffer = await audioContext.decodeAudioData(arrayBuffer)
    const length = audioBuffer.length
    const channels = audioBuffer.numberOfChannels
    const mono = new Float32Array(length)
    for (let c = 0; c < channels; c++) {
      const data = audioBuffer.getChannelData(c)
      for (let i = 0; i < length; i++) mono[i] = (mono[i] ?? 0) + (data[i] ?? 0)
    }
    if (channels > 1) {
      for (let i = 0; i < length; i++) mono[i] = (mono[i] ?? 0) / channels
    }
    const downsampled = resample(mono, audioBuffer.sampleRate, TARGET_RATE)
    const pcm = new Int16Array(downsampled.length)
    for (let i = 0; i < downsampled.length; i++) {
      const sample = Math.max(-1, Math.min(1, downsampled[i] ?? 0))
      pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff
    }
    return pcm
  } finally {
    void audioContext.close().catch(() => {})
  }
}

/**
 * Render the mic button for one composer tool row.
 * @param props - InputZone owner share, the provided draft write path, and the locale seat.
 * @returns the mic control, or nothing when the browser cannot record.
 */
export function MicButton({ input, inputActions, t }: MicButtonProps) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [notice, setNotice] = useState<Notice | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  // Latest draft, so the async onstop path never reads a stale render's input.
  const draftRef = useRef(input.draft)
  draftRef.current = input.draft

  // Clear the transient notice after its window.
  useEffect(() => {
    if (notice === null) return
    const timer = window.setTimeout(() => { setNotice(null) }, NOTICE_MS)
    return () => { window.clearTimeout(timer) }
  }, [notice])

  const releaseStream = (): void => {
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
  }

  /** Insert the transcript into the draft, or copy it when no write path exists. */
  const insert = (text: string): void => {
    if (inputActions !== undefined) {
      const current = draftRef.current
      const needsSpace = current !== '' && !/\s$/.test(current)
      inputActions.setDraft(current + (needsSpace ? ' ' : '') + text)
      return
    }
    void navigator.clipboard.writeText(text).catch(() => {})
    setNotice({ text: t('copied'), kind: 'info' })
  }

  /** Upload one finished recording and route its transcript into the draft. */
  const transcribe = async (blob: Blob): Promise<void> => {
    setPhase('transcribing')
    try {
      const pcm = await blobToPcm16(blob)
      const response = await fetch('/voice/transcribe', {
        method: 'POST',
        headers: { 'content-type': 'audio/l16;rate=16000' },
        body: pcm.buffer as ArrayBuffer,
      })
      const payload = await response.json().catch(() => null) as { text?: unknown; error?: unknown } | null
      if (!response.ok) {
        throw new Error(typeof payload?.error === 'string' ? payload.error : `transcription failed (${response.status})`)
      }
      if (typeof payload?.text !== 'string') throw new Error('transcription returned no text')
      insert(payload.text)
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), kind: 'error' })
    } finally {
      setPhase('idle')
    }
  }

  const start = async (): Promise<void> => {
    setNotice(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mimeType = MediaRecorder.isTypeSupported(PREFERRED_MIME) ? PREFERRED_MIME : ''
      const recorder = mimeType === '' ? new MediaRecorder(stream) : new MediaRecorder(stream, { mimeType })
      streamRef.current = stream
      recorderRef.current = recorder
      const chunks = chunksRef.current
      chunks.length = 0
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data)
      }
      recorder.onstop = () => {
        recorderRef.current = null
        releaseStream()
        void transcribe(new Blob(chunks, { type: recorder.mimeType || PREFERRED_MIME }))
      }
      recorder.start()
      setPhase('recording')
    } catch (error) {
      releaseStream()
      setNotice({ text: error instanceof Error ? error.message : String(error), kind: 'error' })
    }
  }

  const stop = (): void => {
    const recorder = recorderRef.current
    if (recorder !== null && recorder.state !== 'inactive') recorder.stop()
  }

  const onClick = (): void => {
    if (phase === 'idle') void start()
    else if (phase === 'recording') stop()
  }

  if (!MEDIA_SUPPORTED) return null

  const recording = phase === 'recording'
  const busy = phase === 'transcribing'
  const errorText = notice !== null && notice.kind === 'error' ? notice.text : null
  const title = busy ? t('busy') : notice?.text ?? t('title')
  return (
    <span className={css.wrap}>
      <button
        type="button"
        className={`${css.button}${recording ? ` ${css.recording}` : ''}${busy ? ` ${css.busy}` : ''}`}
        title={title}
        aria-label={t('title')}
        disabled={busy}
        onClick={onClick}
      >
        {busy ? <span className={css.spinner} aria-hidden="true" /> : <MicGlyph />}
        {errorText !== null && <span className={css.dot} aria-hidden="true" />}
      </button>
      {errorText !== null && <span className={css.error} role="alert">{errorText}</span>}
    </span>
  )
}
