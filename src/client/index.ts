/**
 * Voice plugin, browser half: a microphone button in the composer tool row
 * (`conversation.input.sendside`, between the context meter and the send
 * button) that records audio, POSTs it to the host /voice/transcribe route,
 * and inserts the transcript into the draft.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: pulls the ui-conversation SlotMap merge (conversation.input.sendside).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { MicButton } from './MicButton.tsx'
import { en, NS, zh, type VoiceKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The voice-input button copy. */
    voice: VoiceKey
  }
}

/** Required services for the mic button, its slot entry, and its copy. */
export const inject = ['slots', 'locale']

/**
 * Client plugin body: register the dictionary and the composer send-side entry.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-voice: dictionaries')
  ctx.slots.inject('conversation.input.sendside', () => ctx.slots.register({
    name: 'conversation.input.sendside',
    id: 'voice',
    order: 10,
    locale: NS,
  }, MicButton))
}
