/**
 * Voice plugin, browser half: a microphone button in the composer tool row
 * (`conversation.input.right`, the standard right-of-input seat) that records
 * audio, POSTs it to the host /voice/transcribe route, and inserts the
 * transcript into the draft.
 *
 * Host services are read by name only through narrow local contracts — this
 * package never imports the DeepSeek Harness source, so it stays installable
 * as an out-of-tree bundle.
 */
import type { Context } from 'cordis'
import { MicButton } from './MicButton.tsx'
import { en, NS, zh } from './locales.ts'

/**
 * Narrow local contract for the host slots service (`ctx.slots`). Only the
 * `inject` + `register` surface the mic button uses is declared; the real
 * service is provided by the stock DSH Web roster.
 */
interface VoiceSlots {
  inject(name: string, factory: () => () => void): void
  register(options: { name: string; id: string; order?: number; locale?: string }, component: unknown): () => void
}

/** Narrow local contract for the host locale service (`ctx.locale`). */
interface VoiceLocale {
  register(ns: string, dictionaries: Record<string, Record<string, string>>): () => void
}

declare module 'cordis' {
  interface Context {
    slots: VoiceSlots
    locale: VoiceLocale
  }
}

/** Required host services: the slot ledger and the locale registry. */
export const inject = ['slots', 'locale']

/**
 * Client plugin body: register the dictionary and the composer right-slot entry.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-voice: dictionaries')
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right',
    id: 'voice',
    order: 10,
    locale: NS,
  }, MicButton))
}
