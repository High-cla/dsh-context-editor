/**
 * M1 read-only surface inspector.
 *
 * Enumerates the model-visible surface of a Session without writing to it.
 * All reads go through public Session/SessionSurface accessors; nothing here
 * calls append, and no projection is mutated.
 */
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'

/** One model-visible surface node, described for humans and for later planning. */
export interface SurfaceRow {
  /** Session sequence of the surface node. */
  readonly seq: number
  /** Session event type that produced this node. */
  readonly eventType: string
  /** Projected message role, or the event type when it projects no message. */
  readonly role: string
  /** Tool name for tool results, resolved from the paired tool/call when present. */
  readonly toolName?: string
  /** Tool call id for tool results. */
  readonly callId?: string
  /** Whether a tool result reports an error. */
  readonly isError?: boolean
  /** Text size in Unicode code points; non-text blocks cost zero. */
  readonly chars: number
  /** Content block kinds, in order, for provenance. */
  readonly blocks: readonly string[]
  /** First line of text content, bounded to PREVIEW_CHARS. */
  readonly preview: string
}

/** Aggregate inspection of one stable surface snapshot. */
export interface SurfaceReport {
  readonly sessionId: string
  readonly nodeCount: number
  readonly rows: readonly SurfaceRow[]
  readonly totalChars: number
}

/** Maximum code points kept in a row preview. */
export const PREVIEW_CHARS = 72

/** Count Unicode code points, not UTF-16 code units. */
export function codePointLength(text: string): number {
  let n = 0
  for (const _ of text) n += 1
  return n
}

/** Collapse whitespace and bound a preview to PREVIEW_CHARS. */
function makePreview(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) if (block.type === 'text') parts.push(block.text)
  const flat = parts.join(' ').replace(/\s+/g, ' ').trim()
  const points = Array.from(flat)
  if (points.length <= PREVIEW_CHARS) return flat
  return points.slice(0, PREVIEW_CHARS).join('') + '…'
}

/** Describe content blocks without interpreting them. */
function describeBlocks(blocks: readonly ContentBlock[]): { chars: number; kinds: string[] } {
  let chars = 0
  const kinds: string[] = []
  for (const block of blocks) {
    kinds.push(block.type)
    if (block.type === 'text') chars += codePointLength(block.text)
  }
  return { chars, kinds }
}

/**
 * Resolve tool names from the complete log: tool/call is log-only and never
 * enters the surface, so pairing must scan the log, not the surface.
 */
function toolNamesByCall(session: Session): Map<string, string> {
  const names = new Map<string, string>()
  for (const event of session.log as readonly any[]) {
    if (event?.type === 'tool/call') names.set(String(event.data.callId), event.data.name)
  }
  return names
}

/**
 * Inspect the current surface. Pure with respect to the session: the only
 * method calls are reads (surface.nodes, eventAt, deriveEventMessage).
 */
export function inspectSurface(session: Session): SurfaceReport {
  const toolNames = toolNamesByCall(session)
  const rows: SurfaceRow[] = []
  let totalChars = 0

  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq) as any
    if (event === undefined || event === null) continue
    const message = session.deriveEventMessage(event) as Message | null

    let content: readonly ContentBlock[] = message?.content ?? []
    if (content.length === 0 && event.type === 'tool/result') content = event.data.message.content

    const { chars, kinds } = describeBlocks(content)
    totalChars += chars

    let toolFields: Partial<SurfaceRow> = {}
    if (event.type === 'tool/result') {
      const callId = String(event.data.message.toolCallId)
      toolFields = { callId, toolName: toolNames.get(callId), isError: event.data.message.isError === true }
    }

    rows.push({
      seq: Number(seq),
      eventType: event.type,
      role: message?.role ?? event.type,
      chars,
      blocks: kinds,
      preview: makePreview(content),
      ...toolFields,
    })
  }

  return {
    sessionId: String(session.id),
    nodeCount: rows.length,
    rows,
    totalChars,
  }
}

/** Render a report as a compact fixed-width table for terminal output. */
export function formatReport(report: SurfaceReport): string {
  const lines: string[] = [
    'session ' + report.sessionId + ': ' + report.nodeCount + ' surface nodes, ' + report.totalChars + ' text code points',
    'seq  role             chars  preview',
  ]
  for (const row of report.rows) {
    const label = row.toolName ? 'tool:' + row.toolName : row.role
    lines.push(
      String(row.seq).padEnd(4) + ' ' + label.padEnd(16) + ' ' + String(row.chars).padStart(5) + '  ' + row.preview,
    )
  }
  return lines.join('\n')
}
