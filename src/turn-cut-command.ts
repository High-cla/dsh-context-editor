/**
 * `/context-prune truncate-message <messageId>`: the one host command this
 * plugin exposes.
 *
 * A click on the Assistant action chooses the boundary; the host resolves the
 * turn, refuses unless the agent's idle phase can be claimed atomically, and
 * replaces the current surface suffix with one empty system node. Nothing is
 * forked, nothing is navigated, and the append-only log keeps every event.
 */
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { CutSession } from './surface.ts'
import { truncateContextAfterMessage } from './truncate-session.ts'

/** Command name; the client action calls it through DSH remote commands. */
export const CUT_COMMAND = 'context-prune'

/** Dependencies the command needs from its mounting plugin. */
export interface CutCommandDeps {
  /** Fail-closed ownership policy for external provider-owned context. */
  writeBlockReason?(agent: unknown, session: unknown): string | undefined
  /**
   * Run one write inside the host's atomically-claimed idle phase.
   * `Agent.runMaintenance` is the gate: it throws when a turn or another
   * maintenance task already owns the agent.
   */
  runIdleWrite?<T>(agent: unknown, task: (signal: AbortSignal) => T | Promise<T>): Promise<T>
}

/** Thousands-separated integer for report text. */
function num(value: number): string {
  return value.toLocaleString('en-US')
}

const USAGE = 'usage: /context-prune truncate-message <assistantMessageId>'

/**
 * Build the command definition.
 * @param deps - host services the command needs.
 */
export function createCutCommand(deps: CutCommandDeps): {
  readonly name: string
  readonly description: string
  readonly input: { readonly hint: string }
  handler(invocation: CommandInvocation): CommandResult | Promise<CommandResult>
} {
  return {
    name: CUT_COMMAND,
    description: 'Cut the current model-visible context after one completed Assistant turn',
    input: { hint: 'truncate-message <assistantMessageId>' },
    handler(invocation: CommandInvocation): CommandResult | Promise<CommandResult> {
      const agent = (invocation as unknown as { agent?: unknown }).agent
      const session = (agent as { session?: unknown } | null | undefined)?.session
      if (session === undefined || session === null) {
        return { kind: 'error', text: 'context-prune: this agent exposes no session.' }
      }
      const words = String((invocation as unknown as { rawInput?: string }).rawInput ?? '').trim().split(/\s+/).filter(Boolean)
      if (words[0] !== 'truncate-message') {
        return { kind: 'error', text: 'context-prune: unknown subcommand ' + (words[0] ?? '(none)') + '.\n' + USAGE }
      }
      const messageId = words[1]
      if (messageId === undefined || words.length !== 2) {
        return { kind: 'error', text: 'context-prune: truncate-message needs exactly one Assistant message id.\n' + USAGE }
      }
      const writeBlockReason = deps.writeBlockReason?.(agent, session)
      if (writeBlockReason !== undefined) {
        return { kind: 'error', text: 'context-prune: truncate refused — ' + writeBlockReason + ' Nothing was written.' }
      }
      // The write runs inside the host's true-idle maintenance phase. That phase is
      // claimed atomically, so a click racing a running turn cannot append a
      // replacement into a surface that is still being driven.
      const gate = deps.runIdleWrite
      if (gate === undefined) {
        return {
          kind: 'error',
          text: 'context-prune: truncate refused — this host cannot prove the Session is idle (no atomic maintenance gate). Nothing was written.',
        }
      }
      return (async (): Promise<CommandResult> => {
        try {
          const result = await gate(agent, async (signal: AbortSignal) => {
            if (signal.aborted) {
              throw new Error('the idle maintenance task was cancelled before writing.')
            }
            return truncateContextAfterMessage(session as CutSession, messageId)
          })
          if (!result.truncated) {
            if (result.alreadyCut) {
              return {
                kind: 'success',
                text: `context unchanged: turn ${result.turn} is already cut at the end of the model-visible context (replacement seq ${result.replacementSeq}); nothing was written.\noperation ${result.operationId}`,
              }
            }
            return {
              kind: 'success',
              text: `context unchanged: turn ${result.turn} is already the end of the model-visible context; nothing was written.`,
            }
          }
          return {
            kind: 'success',
            text: [
              `truncated current Session after turn ${result.turn} · kept that turn and its prefix`,
              `removed ${result.removedMessages} model-visible message(s) across ${result.removedNodes} surface node(s) · approximately ${num(result.removedChars)} characters`,
              `surface replacement seq ${result.replacementSeq}; only model requests drop the removed suffix`,
              'the GUI transcript is append-only by design (DSH has no in-place transcript deletion), so the removed messages stay visible here — a session fork is the only way to make them disappear from the UI',
              `operation ${result.operationId}; repeated clicks on this boundary reuse it instead of appending another replacement`,
              'a provider-side history owner (Billion Context native mode) reconciles this as a client-side history rewrite and re-anchors on its next request; expect one extra full resent request and a coverage gap for the removed range.',
              'the next request may have a lower provider prefix-cache hit beyond the truncation point.',
            ].join('\n'),
          }
        } catch (error) {
          return {
            kind: 'error',
            text: 'context-prune: truncate refused — ' + (error instanceof Error ? error.message : String(error)) + ' Nothing was changed.',
          }
        }
      })()
    },
  }
}
