/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-voice`.
 * @module @deepseek-ai/dsh-voice/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-voice'

/** Cordis companion plugin name. */
export const name = 'dsh-voice-invariant'
/** Service required before the companion can register. */
export const inject = ['invariants']

/**
 * No runtime invariant: this package exposes no independent event sequence or
 * mutable data relation to audit. The one mutable relation it owns — the
 * `voice` settings namespace driving the effective model — is a contract
 * enforced at the owning settings seam, and transcription state is
 * process-local and covered by its own behavior.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
