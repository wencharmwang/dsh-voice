/** `voice` namespace dictionaries. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'voice'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'title': '语音输入',
  'busy': '转写中…',
  'copied': '已复制 transcript copied',
}

/** English dictionary (same key set). */
export const en: Record<VoiceKey, string> = {
  'title': 'Voice input',
  'busy': 'Transcribing…',
  'copied': 'Transcript copied',
}

/** Union of this namespace's dictionary keys. */
export type VoiceKey = keyof typeof zh
