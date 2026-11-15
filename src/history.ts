/**
 * Durable delivery history: what s2s actually sent, read back after a restart.
 *
 * **Why this module exists.** `s2s_history` used to read `broker.history()`,
 * which is a process-scoped `Map` capped at 200 entries. A host restart emptied
 * it, so a reader saw "no messages" with no way to tell that from "none were
 * ever sent" — and the *index* (`s2s_sessions`) kept working, because it reads
 * the session corpus rather than that Map. The asymmetry is what made the
 * symptom look like a bug in history specifically.
 *
 * **Why not simply read the ledger.** The planned fix was "history reads the
 * ledger", but the ledger is optional infrastructure: this deployment mounts no
 * `storageDomain` at all, so `open()` fails and a ledger-only read returns the
 * same empty list for a different reason. A fix that changes the explanation
 * without changing the symptom is not a fix.
 *
 * **The durable source.** Every delivery carries a `msgId` in its first line
 * (`[s2s message] msgId=…` / `[s2s-lifecycle message] msgId=…`), written into
 * the **target's session log**. That token exists precisely so a delivery can be
 * matched to its log entry after a restart, and the ledger's own `landed`
 * derivation already depends on it. Reading it back is therefore not a new
 * source of truth — it is the same one, addressed directly.
 *
 * Sources are merged and **labelled**: a reader is told which source answered,
 * because "the ledger says X" and "the log says X" carry different confidence
 * and different failure modes.
 *
 * @module dsh-s2s/history
 */
import type { Context } from '@deepseek-ai/cordis'
import type { S2sLedger } from './ledger.ts'

/** One delivered message, as reconstructed from whichever source answered. */
export interface HistoryEntry {
  /** The delivery's idempotency token, when the source recorded one. */
  readonly msgId: string | undefined
  readonly from: string
  readonly at: number
  readonly replyTo?: string
  /** First line of the body, trimmed for display. */
  readonly preview: string
  /** Which source produced this entry. Never inferred — always recorded. */
  readonly source: 'ledger' | 'session-log' | 'memory'
  /**
   * The log record's `seq`, when this came from a session log.
   *
   * Carried (not displayed) because the ledger's `landedSeq` contract *is* this
   * number: `reconcile` reads a log through this same parser and writes it back.
   */
  readonly seq?: number
}

/**
 * What one raw session-log scan found, and whether it had to drop anything.
 *
 * The shape exists to make **truncation observable**, which is the whole point
 * of the 0b fix. The previous signature returned a bare array, so a caller could
 * not tell "the log holds these N deliveries" from "I stopped reading at N" —
 * and `reconcile` read a truncated list as the complete truth and left every
 * later delivery `inboxed` forever. `dropped` is the count that could not be
 * returned; 0 means the scan saw the whole log.
 */
export interface LogRead {
  /** Deliveries returned, oldest first (the log's own order). */
  readonly entries: readonly HistoryEntry[]
  /** Deliveries matched but not returned because of {@link LOG_SCAN_LIMIT}. */
  readonly dropped: number
}

/** The merged result, plus what the reader must know to trust it. */
export interface HistoryResult {
  readonly entries: readonly HistoryEntry[]
  /** Sources that were consulted and what each yielded. Order = precedence. */
  readonly sources: readonly { readonly name: HistoryEntry['source']; readonly ok: boolean; readonly note: string; readonly count: number }[]
}

/** Bound one read so a slow session cannot stall the tool. */
const READ_TIMEOUT_MS = 8_000

/**
 * How many entries a session-log scan will return at most.
 *
 * **This used to be 200, and that silently capped what `reconcile` could ever
 * see.** The log is append-only, this loop walks it from the front, so "first
 * 200 deliveries" means every delivery after the 200th is invisible forever —
 * measured: `b0fed230` held 290 s2s deliveries and `reconcile` reported
 * `200 deliver(ies) visible`, advancing 0 rows while 90 were right there in the
 * log. Raising the number alone only moves the cliff, so the read now takes the
 * **newest** entries and reports whether it had to drop any
 * ({@link readSessionLog} returns a `LogRead}`).
 *
 * Why a cap at all: a session with 20k deliveries must not be fully parsed on
 * every reconcile tick. Why 5000: larger than any log measured here (max 290)
 * with room to grow, and a full decode of the biggest one is still single-digit
 * milliseconds.
 */
const LOG_SCAN_LIMIT = 5_000

/**
 * One `user/message` record that carries an s2s header, reduced for display.
 *
 * The header format is shared with the browser half (`src/client/index.js`
 * parses it) and with the ledger's `landed` derivation, so it is matched by the
 * same shape those two use: `[s2s message]` / `[s2s-lifecycle message]` followed
 * by `key=value` pairs on the first line.
 */
const HEADER_RE = /^\[s2s(?:-lifecycle)? message\]\s+(.*)$/

/** Parse the `key=value` pairs of one s2s header line. */
function parseHeader(line: string): Record<string, string> | undefined {
  const m = HEADER_RE.exec(line.trim())
  if (m === null) return undefined
  const fields: Record<string, string> = {}
  for (const part of m[1]!.split(/\s+/)) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    fields[part.slice(0, eq)] = part.slice(eq + 1)
  }
  return fields
}

/** Epoch ms from an ISO instant, or `undefined` when unparseable. */
function timeOf(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : undefined
}

/**
 * Read deliveries back out of one session's log.
 *
 * Why the log and not the ledger: the log is written by the host for every
 * delivered message regardless of whether any storage backend is mounted, so it
 * is the only source that survives a restart in a storage-less deployment.
 *
 * This is also the primitive `reconcile` uses to advance a row to `landed`: the
 * ledger's contract is "the `seq` of the target-log `user/message` that matched
 * this `msgId`", so the `seq` is returned rather than discarded. One parser, so
 * history and reconcile can never disagree about what a landed delivery is.
 *
 * Returns the **newest** {@link LOG_SCAN_LIMIT} deliveries, not the oldest. The
 * log is append-only, so a front-anchored window freezes the reader at the first
 * N ever written and hides everything after them — which is exactly how 126 rows
 * became permanently unreachable. Walking backwards keeps the window over the
 * recent tail, where the deliveries reconcile still needs to judge live.
 *
 * @param ctx - context carrying `sessionQuery` (optional infrastructure).
 * @param sessionId - the session whose log to read (the **target**).
 * @param timeoutMs - bound on the read; a slow session must not stall a caller.
 * @returns the entries found plus how many were dropped, or `undefined` when the
 *   read failed (so the caller can report "could not read" rather than
 *   "nothing there").
 */
export async function readSessionLog(
  ctx: Context,
  sessionId: string,
  timeoutMs = READ_TIMEOUT_MS,
): Promise<LogRead | undefined> {
  const query = ctx.get('sessionQuery') as
    | { readSession(id: string): Promise<unknown> }
    | undefined
  if (query === undefined) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let record: unknown
  try {
    record = await Promise.race([
      query.readSession(sessionId),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { reject(new Error(`timed out after ${timeoutMs}ms`)) }, timeoutMs)
      }),
    ])
  } catch (error: unknown) {
    ctx.logger.warn(
      `s2s history: could not read the log of "${sessionId}" (${String(error)}); `
      + 'session-log history is unavailable for this session.',
    )
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  const events = (record as { events?: unknown } | undefined)?.events
  if (!Array.isArray(events)) return undefined

  // Walk the log **backwards** and keep the newest LOG_SCAN_LIMIT deliveries.
  // The forward walk this replaces stopped at the 200th delivery ever written and
  // made every later one permanently invisible to `reconcile`; reversing keeps
  // the window on the tail, which is the end that keeps growing.
  const out: HistoryEntry[] = []
  let dropped = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as { type?: unknown; seq?: unknown; time?: unknown; data?: unknown }
    if (event.type !== 'user/message') continue
    const data = event.data as { content?: unknown; source?: { kind?: unknown } } | undefined
    // Only s2s's own deliveries: a user could paste a message that looks like a
    // header, and `source.kind` is the host's own attribution, not text.
    if (data?.source?.kind !== 'dsh-s2s') continue
    const content = data.content
    if (!Array.isArray(content)) continue
    const text = content.map((c) => (c as { text?: unknown })?.text ?? '').join('')
    const lines = text.split('\n')
    const fields = parseHeader(lines[0] ?? '')
    if (fields === undefined) continue
    if (out.length >= LOG_SCAN_LIMIT) {
      // Counted, never silently skipped: this number is the difference between
      // "the log has exactly these deliveries" and "I stopped reading".
      dropped += 1
      continue
    }
    const body = lines.slice(1).join(' ').trim()
    out.push({
      msgId: fields.msgId,
      from: fields.from ?? '(unknown)',
      at: timeOf(fields.at) ?? (typeof event.time === 'number' ? event.time : 0),
      ...(fields.replyTo === undefined || fields.replyTo === '-' ? {} : { replyTo: fields.replyTo }),
      preview: (body.length > 0 ? body : (lines[0] ?? '')).slice(0, 160),
      ...(typeof event.seq === 'number' ? { seq: event.seq } : {}),
      source: 'session-log',
    })
  }
  // Restore the log's own order (oldest first) so callers that merge on
  // `seq`/time keep the same reading direction as before.
  out.reverse()
  return { entries: out, dropped }
}

/**
 * Merge the durable sources for one session's delivery history.
 *
 * Precedence is ledger → session log → in-process memory, and each source
 * reports separately: a reader must be able to see *which* one answered, since
 * "the ledger tracked it" and "the target's log shows the header" are different
 * claims. Entries are de-duplicated by `msgId` (first source wins), then sorted
 * newest first.
 *
 * @param ctx - context carrying the optional services.
 * @param sessionId - the session to report on.
 * @param opts.ledger - the ledger service, when one is mounted.
 * @param opts.memory - process-scoped entries, used only as a last resort.
 * @param opts.limit - maximum entries to return (default 50).
 */
export async function readHistory(
  ctx: Context,
  sessionId: string,
  opts: { ledger?: S2sLedger | undefined; memory?: readonly HistoryEntry[] | undefined; limit?: number } = {},
): Promise<HistoryResult> {
  const limit = opts.limit ?? 50
  const sources: { name: HistoryEntry['source']; ok: boolean; note: string; count: number }[] = []
  const merged: HistoryEntry[] = []

  // 1. Ledger — authoritative for *s2s's own attempts*, when it is usable.
  const ledger = opts.ledger
  if (ledger === undefined) {
    sources.push({ name: 'ledger', ok: false, note: 'not mounted', count: 0 })
  } else if (!ledger.isOpen) {
    sources.push({ name: 'ledger', ok: false, note: 'mounted but not open (see s2s_status `handshake:`; the host store is present)', count: 0 })
  } else {
    try {
      const rows = await ledger.query({ sessionId })
      for (const row of rows) {
        merged.push({
          msgId: row.msgId,
          from: row.from,
          at: row.createdAt,
          ...(row.replyTo === null || row.replyTo === undefined ? {} : { replyTo: row.replyTo }),
          preview: row.text.slice(0, 160),
          source: 'ledger',
        })
      }
      sources.push({ name: 'ledger', ok: true, note: 'open', count: rows.length })
    } catch (error: unknown) {
      sources.push({ name: 'ledger', ok: false, note: `query failed: ${String(error)}`, count: 0 })
    }
  }

  // 2. The target's session log — the source that survives a restart with no
  //    storage backend at all.
  const logged = await readSessionLog(ctx, sessionId)
  if (logged === undefined) {
    sources.push({ name: 'session-log', ok: false, note: 'no sessionQuery mounted, or the read failed', count: 0 })
  } else {
    // The note must say when the window was hit, or a truncated read is
    // indistinguishable from a complete one — the defect 0b fixes.
    const note = logged.dropped === 0
      ? 'read'
      : `read (truncated: ${String(logged.dropped)} older deliver(ies) outside the ${String(LOG_SCAN_LIMIT)}-entry window)`
    sources.push({ name: 'session-log', ok: true, note, count: logged.entries.length })
    merged.push(...logged.entries)
  }

  // 3. In-process memory — last resort, and only what this process saw.
  const memory = opts.memory ?? []
  if (memory.length > 0) {
    sources.push({ name: 'memory', ok: true, note: 'process-scoped only', count: memory.length })
    merged.push(...memory)
  } else {
    sources.push({ name: 'memory', ok: false, note: 'empty (process-scoped: a restart clears it)', count: 0 })
  }

  // De-duplicate by msgId with source precedence preserved; entries without an
  // id cannot be de-duplicated, so they are all kept.
  const seen = new Set<string>()
  const deduped: HistoryEntry[] = []
  for (const entry of merged) {
    if (entry.msgId !== undefined) {
      if (seen.has(entry.msgId)) continue
      seen.add(entry.msgId)
    }
    deduped.push(entry)
  }
  deduped.sort((a, b) => b.at - a.at)

  return { entries: deduped.slice(0, limit), sources }
}
