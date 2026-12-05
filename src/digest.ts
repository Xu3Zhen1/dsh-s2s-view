/**
 * s2s digest — session-history facts for the model, without message bodies.
 *
 * One call answers: which conversations exist, grouped under their session id,
 * when each was last touched, and whether its last turn is still open. A row
 * carries the LAST EVENT'S TYPE and the time it landed — never its text — so
 * the view stays cheap in context and safe to hand around.
 *
 * ## Where the facts come from, and why it is only ONE optional dependency
 *
 * `SessionCorpus.listSessions()` returns session HEADERS. A header carries the
 * id and the creation time but no last-activity time, so "where did it stop"
 * cannot be answered from the corpus alone:
 *
 * - `readTitleSnapshots()` gives titles, but folds them out of a full log read
 *   internally and exposes no events.
 * - `observeSession()` also builds a full replay-validated log per session, but
 *   it is synchronous and restores a Session object — a read-shaped call with a
 *   write-shaped cost — so a 19-session menu would block the event loop.
 * - `readSession()` returns the balanced log at I/O cost only, and its only
 *   deep tie to the session package is one static replay-validate call.
 *
 * This module therefore reads `sessionQuery.readSession()` and reduces each log
 * to a timeline of `{ seq, type, time }` — types and times, no payloads. The
 * single session-package call is PROBED once per process and the capability is
 * reported honestly: when it is unavailable the menu still lists every
 * conversation, with the timeline column marked unavailable instead of the
 * whole call failing.
 *
 * @module dsh-s2s/digest
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** Cordis plugin name of the digest tool family. */
export const name = 's2s-digest'

/** Services the digest tool consumes; a missing one degrades, never throws. */
export const inject = ['tools']

/** Public tool name, also the key the harness prompt refers to. */
export const DIGEST_TOOL_NAME = 's2s_digest'

/** Conversations rendered by one call. */
const DEFAULT_LIMIT = 20

/** Hard cap on conversations rendered by one call. */
const MAX_LIMIT = 200

/**
 * How many session logs `s2s_digest` reads at once (2026-12-05).
 *
 * The reads are independent, so a serial loop bought nothing but latency: on
 * this machine the digest walked **181** logs one after another before it even
 * applied the caller's filter. Bounded (not unbounded) concurrency keeps the
 * open-file count sane while removing the serial wait.
 */
const READ_CONCURRENCY = 8

/** Run `fn` over `items` with at most `limit` in flight, preserving order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: workers }, async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      out[index] = await fn(items[index]!)
    }
  }))
  return out
}

/** Per-session log deadline: one slow log must not hold up the whole digest. */
const READ_TIMEOUT_MS = 8_000

/** Session-package import specifier; the one cross-package tie this view has. */
const SESSION_PACKAGE = '@deepseek-ai/dsh-session'

/** Event types that frame a turn without being a move inside it. */
const STRUCTURAL_EVENT_TYPES = new Set([
  'turn/start',
  'step/start',
  'step/end',
  'assistant/chunk',
  'session/meta',
  'request/header',
])

/** One reduced timeline fact: type and time only, never the payload. */
interface TimelineFact {
  readonly seq: number
  readonly type: string
  readonly time: number | undefined
}

/** One session's digest row. */
interface DigestRow {
  readonly sessionId: string
  readonly title: string | undefined
  readonly createdAt: number | undefined
  readonly lastAt: number | undefined
  readonly lastType: string | undefined
  readonly lastSeq: number | undefined
  readonly openTurn: boolean
  readonly readError: string | undefined
}

/** Why the timeline capability is unavailable, when it is. */
interface TimelineCapability {
  readonly read: ((sessionId: string) => Promise<TimelineFact[]>) | undefined
  readonly reason: string | undefined
}

/** Cached probe result: the session module is resolved once per process. */
let capability: TimelineCapability | undefined

/**
 * Last title-folding diagnostic for the current call, if any.
 *
 * G9: a fallback path must leave an observable trace. Without this, a broken
 * title read is indistinguishable from "this session has no title" — the exact
 * ambiguity that hid the `(untitled)` regression.
 */
let titleDiagnostic: string | undefined

/** Record why titles could not be folded (cleared at the start of each digest). */
function noteTitleDiagnostic(reason: string): void {
  titleDiagnostic = reason
}

/** Structural view of the host's `sessionQuery` service. */
interface SessionQueryLike {
  listSessions(signal?: AbortSignal): Promise<unknown>
  readTitleSnapshots(sessionIds: readonly string[], signal?: AbortSignal): Promise<unknown>
}

/** Structural view of the parts of the session package this view replays. */
interface SessionModuleLike {
  /**
   * The `Session` **class**, not a module-level `create`.
   *
   * `@deepseek-ai/dsh-session` exports `Session` (with a *static* `create`), plus
   * `SessionStore` etc. — it has never exported a bare `create`. An earlier
   * revision probed `mod.create`, which is always `undefined`, so the timeline
   * column reported "Session.create is not exported by this host revision" on
   * every host including the 0.1.x ones it was written against. The capability
   * probe must look where the function actually lives.
   */
  Session?: {
    create?: (id: string, seed: readonly unknown[], header: unknown, inheritedEventCount: unknown) => unknown
  }
}

/** The shape `readSession` resolves to, as far as this view reads it. */
interface StoredLog {
  /**
   * The COMPLETE detached creation header, passed through verbatim.
   *
   * It must not be narrowed: `Session.create` replay-validates it with the
   * host's `validateSessionHeader`, which requires `version === 4`, a matching
   * `id`, and a numeric `createdAt`. An earlier revision kept only `{ id }`,
   * which made EVERY replay throw `session header version must be 4, got
   * undefined` and turned the whole timeline column into a read failure.
   */
  readonly session: unknown
  readonly events: readonly unknown[]
  readonly inheritedEventCount: unknown
}

/** Text output contract shared with the other s2s model tools. */
const OUTPUT = {
  schema: { type: 'object' as const, additionalProperties: false as const, properties: { text: { type: 'string' as const, required: true as const } } },
  render(_args: object, value: { text: string }): ContentBlock[] {
    return [{ type: 'text', text: value.text }]
  },
}

/** Error message of an unknown thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Short display form of a session id: the uuid part, first 8 characters. */
function shortId(sessionId: string): string {
  return sessionId.replace(/^session-/, '').slice(0, 8)
}

/** Render an epoch-ms instant as the caller's local calendar time. */
function localTime(epochMs: number | undefined): string {
  if (epochMs === undefined || !Number.isFinite(epochMs)) return 'time unknown'
  const d = new Date(epochMs)
  if (Number.isNaN(d.getTime())) return 'time unknown'
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Epoch ms of a finished session's creation time, read from its header. */
function headerTime(snapshot: unknown): number | undefined {
  // `listSessions()` returns `{ header, live, persisted }`, so the creation
  // instant lives at `header.createdAt`. Reading a top-level `headerTime` was
  // always undefined — which is why the "last=" column reported `time unknown`
  // for every row. `listRowId` below reads `header.id` from the same shape and
  // works, which is the control that proves the row shape.
  const t = (snapshot as { header?: { createdAt?: unknown } })?.header?.createdAt
  return typeof t === 'number' && Number.isFinite(t) ? t : undefined
}

/**
 * The host's durable projection cache, reached structurally so this plugin needs
 * no dependency on the package. `discovery.ts` documents the same face:
 * `cachedSnapshot(header, keys)` is the **zero-I/O** read of the current
 * checkpoint's rows.
 */
interface ProjectionCacheLike {
  cachedSnapshot(meta: unknown, keys?: readonly string[]): { readonly values?: { readonly title?: unknown } } | undefined
}

/**
 * A cheap "when did this session last change" key, without touching its log.
 *
 * Why this exists (2026-12-05): the digest orders by `lastAt`, which only the
 * log knows, so an unfiltered call read **every** session's log just to sort.
 * `listSessions()` carries only `header.createdAt`, which is the wrong fact —
 * an old session active this morning would sort last.
 *
 * The title snapshot does carry `updatedAt`, and the projection cache hands it
 * out with no I/O. It is a **proxy, not the truth**: a session whose title was
 * never set has no snapshot, and a log can change without a title update. So it
 * is used to decide *which* rows to examine, and the row that gets printed still
 * reports its own `lastAt` read from the log. Callers are told which key ranked
 * the page.
 *
 * @returns epoch ms, or `undefined` when the cache cannot answer.
 */
function cheapUpdatedAt(cache: ProjectionCacheLike | undefined, entry: unknown): number | undefined {
  if (cache === undefined || typeof cache.cachedSnapshot !== 'function') return undefined
  try {
    const view = cache.cachedSnapshot((entry as { header?: unknown })?.header, ['title'])
    const title = view?.values?.title as { updatedAt?: unknown } | undefined
    const t = title?.updatedAt
    return typeof t === 'number' && Number.isFinite(t) ? t : undefined
  } catch {
    // A cache that throws is a missing key, never a hard failure: the digest
    // falls back to another ranking key and says so.
    return undefined
  }
}

/**
 * Title text from one `readTitleSnapshots` settled value.
 * **The host returns a title SNAPSHOT OBJECT, not a bare string.** Its shape is
 * `{ title, messageSeqs, source, eventSeq, updatedAt }` (see
 * `@deepseek-ai/dsh-session-title`'s `titleSnapshotFromState`). The snapshot is
 * what `readTitleSnapshots` hands back under `value.title`; the string lives at
 * `value.title.title`.
 *
 * An earlier revision of this function tested `typeof value.title === 'string'`
 * and therefore skipped EVERY title — the digest kept rendering `(untitled)` for
 * sessions whose logs plainly carried a `session/title` event. A bare string is
 * still accepted so a host that flattens the snapshot keeps working.
 * @param raw - `value.title` from the settled result.
 * @returns the title text, or `undefined` when there is none.
 */
function titleTextOf(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.length > 0 ? raw : undefined
  const nested = (raw as { title?: unknown } | undefined)?.title
  return typeof nested === 'string' && nested.length > 0 ? nested : undefined
}

/**
 * Fill each row's `title` from the host's title folder, in one batch.
 *
 * Titles are a *view* concern here: a failure to fold them must not sink the
 * digest, so this never throws. The host settles each id independently
 * (`{ sessionId, status: 'fulfilled', value } | { sessionId, status: 'rejected', reason }`);
 * the session id is on the settlement itself (not only inside `value.session`),
 * and a session with no title event omits `title` from `value` entirely.
 * @param query - the host session-query service.
 * @param rows - rows to annotate.
 * @returns the rows, with `title` filled in where the host knows one.
 */
async function attachTitles(query: SessionQueryLike, rows: readonly DigestRow[]): Promise<DigestRow[]> {
  if (rows.length === 0) return [...rows]
  // G9: a fallback must leave an observable trace. Titles are decorative, so a
  // failure must not sink the digest — but it must not be silent either, or a
  // broken title path is indistinguishable from "this session has no title".
  if (typeof (query as { readTitleSnapshots?: unknown }).readTitleSnapshots !== 'function') {
    noteTitleDiagnostic('unavailable: the host sessionQuery exposes no readTitleSnapshots()')
    return [...rows]
  }
  let settled: unknown
  try {
    settled = await withDeadline(query.readTitleSnapshots(rows.map(row => row.sessionId)), READ_TIMEOUT_MS)
  } catch (error: unknown) {
    noteTitleDiagnostic('read failed: ' + messageOf(error))
    return [...rows]
  }
  if (!Array.isArray(settled)) {
    noteTitleDiagnostic('read failed: readTitleSnapshots did not resolve to an array (got ' + typeof settled + ')')
    return [...rows]
  }
  const byId = new Map<string, string>()
  let rejected = 0
  for (const entry of settled) {
    const result = entry as {
      sessionId?: unknown
      status?: unknown
      reason?: unknown
      value?: { session?: { id?: unknown }, title?: unknown }
    }
    if (result?.status === 'rejected') {
      rejected++
      continue
    }
    // Prefer the settlement's own sessionId; fall back to the cloned header id.
    const id = typeof result?.sessionId === 'string' ? result.sessionId : result?.value?.session?.id
    const title = titleTextOf(result?.value?.title)
    if (typeof id === 'string' && title !== undefined) byId.set(id, title)
  }
  if (byId.size === 0 && rejected > 0) {
    noteTitleDiagnostic(
      rejected === settled.length
        ? 'read failed: all ' + rejected + ' session(s) were rejected by the title folder'
        : 'partial: ' + rejected + ' of ' + settled.length + ' session(s) rejected, no titles folded',
    )
  }
  return rows.map(row => {
    const title = byId.get(row.sessionId)
    return title === undefined ? row : { ...row, title }
  })
}

/** Session id of one `irreversible.list` row. */
function listRowId(snapshot: unknown): string | undefined {
  const id = (snapshot as { header?: { id?: unknown } })?.header?.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/**
 * Reduce a balanced event log to timeline facts.
 *
 * Payloads are dropped at the boundary: only `seq`, `type`, and `time` leave
 * this function, so no message text can reach the model through this view.
 * @param events - events in ascending seq order.
 * @returns the reduced timeline.
 */
function reduceTimeline(events: readonly unknown[]): TimelineFact[] {
  const facts: TimelineFact[] = []
  for (let i = 0; i < events.length; i++) {
    const event = events[i] as { seq?: unknown; type?: unknown; time?: unknown } | undefined
    const type = event?.type
    if (typeof type !== 'string') continue
    facts.push({
      seq: typeof event?.seq === 'number' ? event.seq : i,
      type,
      time: typeof event?.time === 'number' && Number.isFinite(event.time) ? event.time : undefined,
    })
  }
  return facts
}

/**
 * Resolve the timeline capability once per process.
 *
 * The probe replays an empty log under a session id that cannot be stored, so
 * the call must fail: HOW it fails decides whether the export exists. A missing
 * export yields no reader plus a reason, which the caller renders as an
 * unavailable column rather than a failed call.
 * @returns the cached capability.
 */
async function timelineCapability(): Promise<TimelineCapability> {
  if (capability !== undefined) return capability
  let mod: SessionModuleLike
  try {
    mod = (await import(SESSION_PACKAGE)) as SessionModuleLike
  } catch (error: unknown) {
    capability = { read: undefined, reason: `session package not importable: ${messageOf(error)}` }
    return capability
  }
  if (typeof mod.Session?.create !== 'function') {
    capability = { read: undefined, reason: 'Session.create is not exported by this host revision' }
    return capability
  }
  try {
    mod.Session.create('s2s-digest-probe', [], {}, 0)
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      capability = { read: undefined, reason: 'Session.create is exported but not callable on this host' }
      return capability
    }
  }
  const create = mod.Session.create
  capability = {
    read: async (sessionId: string): Promise<TimelineFact[]> => {
      const log = await readStoredLog(sessionId)
      // Replay-validate before folding: a corrupt log must be reported as that
      // session's read error instead of silently producing a wrong timeline.
      create(sessionId, log.events, log.session, log.inheritedEventCount)
      return reduceTimeline(log.events)
    },
    reason: undefined,
  }
  return capability
}

/** Read one stored log through the host's session-query service. */
async function readStoredLog(sessionId: string): Promise<StoredLog> {
  const query = currentQuery
  if (query === undefined) throw new Error('sessionQuery is not mounted')
  const record = await withDeadline(query.readSession(sessionId), READ_TIMEOUT_MS)
  if (record === undefined || record === null) throw new Error('session-query returned no log')
  const events = (record as { events?: unknown }).events
  if (!Array.isArray(events)) throw new Error('session-query returned no event log')
  // Pass the header through COMPLETE. Narrowing it here is what broke the
  // timeline: `Session.create` below replay-validates the header, and a
  // `{ id }`-only shape fails the host's `validateSessionHeader` on `version`.
  const session = (record as { session?: unknown }).session
  return {
    session: session !== undefined && session !== null && typeof session === 'object' ? session : undefined,
    events,
    inheritedEventCount: (record as { inheritedEventCount?: unknown }).inheritedEventCount ?? 0,
  }
}

/** Bound one awaited read so a single slow session cannot stall the digest. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { reject(new Error(`timed out after ${ms}ms`)) }, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** The `sessionQuery` service bound for the current call. */
let currentQuery: (SessionQueryLike & { readSession(sessionId: string): Promise<unknown> }) | undefined

/** Whether a type string is a move rather than turn framing. */
function isMove(type: string): boolean {
  return !STRUCTURAL_EVENT_TYPES.has(type)
}

/**
 * Fold one reduced timeline into the row's "where did it stop" facts.
 * @param facts - reduced timeline in ascending seq order.
 * @returns the tail facts, or undefined for an empty log.
 */
function summarizeTimeline(facts: readonly TimelineFact[]): {
  lastAt: number | undefined
  lastType: string | undefined
  lastSeq: number | undefined
  openTurn: boolean
} {
  if (facts.length === 0) {
    return { lastAt: undefined, lastType: undefined, lastSeq: undefined, openTurn: false }
  }
  const tail = facts[facts.length - 1] as TimelineFact
  let lastMove: TimelineFact | undefined
  for (let i = facts.length - 1; i >= 0; i--) {
    const fact = facts[i] as TimelineFact
    if (isMove(fact.type)) { lastMove = fact; break }
  }
  // A tail of pure turn framing means the log ends mid-turn: the turn opened
  // and never closed, which is exactly the "stopped here" signal this view is
  // for. The newest move before that framing is what it stopped on.
  const openTurn = STRUCTURAL_EVENT_TYPES.has(tail.type) && tail.type !== 'session/meta'
  const reported = openTurn ? (lastMove ?? tail) : tail
  return {
    lastAt: reported.time ?? tail.time ?? facts[0]?.time,
    lastType: reported.type,
    lastSeq: reported.seq,
    openTurn,
  }
}

/** Labels for the `who` column. */
const ACTOR_OF_TYPE: Readonly<Record<string, string>> = {
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/call': 'assistant',
  'tool/result': 'tool',
  'todo/write': 'assistant',
  'turn/end': 'turn',
}

/** The actor implied by an event type, for the row's `who` column. */
function actorOf(type: string): string {
  return ACTOR_OF_TYPE[type] ?? 'system'
}

/** Session id used when the caller asked for its own session. */
const SELF = 'self'

/**
 * Resolve which session ids to render.
 * @param all - every known row for the host.
 * @param requested - the caller's `session_id` filter, when given.
 * @param callerId - the calling session's id, when the harness supplied one.
 * @returns the selected rows plus a note when a filter matched nothing.
 */
function selectRows(
  all: readonly DigestRow[],
  requested: string | undefined,
  callerId: string | undefined,
): { rows: DigestRow[]; note: string | undefined } {
  if (requested === undefined || requested.length === 0) return { rows: [...all], note: undefined }
  const wanted = requested === SELF && callerId !== undefined ? callerId : requested
  const exact = all.filter(row => row.sessionId === wanted)
  if (exact.length > 0) return { rows: exact, note: undefined }
  const partial = all.filter(row => row.sessionId.includes(wanted) || (row.title ?? '').includes(wanted))
  if (partial.length > 0) {
    return { rows: partial, note: `matched ${partial.length} session(s) by id/title substring "${requested}"` }
  }
  return { rows: [], note: `no known session matches "${requested}"` }
}

/** Render one row as a single menu line. */
function renderRow(row: DigestRow): string {
  const flags: string[] = []
  if (row.openTurn) flags.push('OPEN TURN')
  if (row.readError !== undefined) flags.push(`read failed: ${row.readError}`)
  const where = row.lastType === undefined
    ? (row.readError === undefined ? 'empty log' : 'timeline unavailable')
    : `${actorOf(row.lastType)} -> ${row.lastType}  #${row.lastSeq}`
  return `- ${row.title ?? '(untitled)'}  [${shortId(row.sessionId)}]  `
    + `last=${localTime(row.lastAt ?? row.createdAt)}  ${where}`
    + (flags.length === 0 ? '' : `  [${flags.join('; ')}]`)
}

/**
 * Build the digest text for one host.
 * @param ctx - plugin context, used to reach the host's services.
 * @param args - caller filters.
 * @returns the rendered digest, or an explanation when the source is absent.
 */
async function buildDigest(
  ctx: Context,
  args: { session_id?: string; limit?: number; running_only?: boolean },
  callerId: string | undefined,
): Promise<string> {
  const query = ctx.get('sessionQuery') as (SessionQueryLike & { readSession(sessionId: string): Promise<unknown> }) | undefined
  if (query === undefined) {
    return 's2s_digest needs the host session-query service, which is not mounted here. '
      + 'Mount the session-query + session-query-sqlite bundles in the profile, then retry.'
  }
  currentQuery = query
  titleDiagnostic = undefined

  const listed = await query.listSessions()
  // Ranking key for the bounded-read path below; filled while the rows are built
  // so each listing entry is visited once.
  const projection = ctx.get('sessionProjectionCache') as ProjectionCacheLike | undefined
  const cheapKey = new Map<string, number>()
  const rows: DigestRow[] = Array.isArray(listed)
    ? listed.flatMap((entry): DigestRow[] => {
      const id = listRowId(entry)
      if (id === undefined) return []
      const cheap = cheapUpdatedAt(projection, entry)
      if (cheap !== undefined) cheapKey.set(id, cheap)
      return [{
        sessionId: id,
        title: undefined,
        createdAt: headerTime(entry),
        lastAt: undefined,
        lastType: undefined,
        lastSeq: undefined,
        openTurn: false,
        readError: undefined,
      }]
    })
    : []

  // Titles: read them in ONE batch through the host's folder.
  //
  // `readTitleSnapshots` was declared on the interface from the start but never
  // called, so `title` stayed hardcoded `undefined` and every row rendered as
  // `(untitled)` even when the session had a title. The host returns one
  // settled result per unique id (`{ sessionId, status, value }`), where `value`
  // is `{ session, title? }` and `value.title` is a title SNAPSHOT object
  // (`{ title, messageSeqs, source, eventSeq, updatedAt }`), not a string.
  //
  // Titles are read LATE, for the rows that will actually be printed: folding
  // all known sessions (367 at the time of writing) is a full-corpus scan and
  // blew the 8 s deadline, which surfaced as `[titles] read failed: timed out`.
  // A digest showing at most `limit` rows must never pay for the whole corpus.

  const cap = await timelineCapability()
  const limit = args.limit === undefined || !Number.isFinite(args.limit)
    ? DEFAULT_LIMIT
    : Math.min(Math.max(Math.floor(args.limit), 1), MAX_LIMIT)
  // ★ Filter BEFORE the timeline reads, and read concurrently (2026-12-05).
  //
  // Measured on this machine: 181 sessions, and asking for ONE of them by id
  // still paid for all 181 logs, read **one after another**. The digest's own
  // title path had already been made late and bounded (see the note above:
  // "folding all known sessions … blew the 8 s deadline"); the timeline read
  // never got the same treatment.
  //
  // The fallback keeps a real capability: `selectRows` also matches by TITLE
  // substring, and titles are attached only after this point, so a filter that
  // matches nothing by id must still scan the corpus or it would silently stop
  // finding sessions the caller can find today.
  const prefiltered = ((): DigestRow[] => {
    if (args.session_id !== undefined) {
      const hit = selectRows(rows, args.session_id, callerId)
      return hit.rows.length > 0 ? hit.rows : rows
    }
    // ★ Bound the UNFILTERED read too (2026-12-05).
    //
    // Without a filter the digest must order by "last activity", which only the
    // log knows — so it read every session's log (301 on this machine) purely to
    // sort, and then showed `limit` (default 20). That is 15x the work for 1/15th
    // of the answer.
    //
    // Now: rank by the projection cache's `updatedAt` when it can answer (zero
    // I/O), fall back to `createdAt`, examine only the top `limit`, and tell the
    // caller that the rest were not examined. The rows that ARE printed still
    // report `lastAt` read from their own log — the ranking only decides who gets
    // looked at, never what a row claims.
    if (rows.length > limit) {
      const rank = (row: DigestRow): number => cheapKey.get(row.sessionId) ?? row.createdAt ?? 0
      return [...rows].sort((a, b) => rank(b) - rank(a)).slice(0, limit)
    }
    return rows
  })()
  const readFacts = cap.read
  const rowsWithTimeline: DigestRow[] = readFacts === undefined
    ? prefiltered.map(row => ({ ...row, readError: cap.reason }))
    : await mapLimit(prefiltered, READ_CONCURRENCY, async (row): Promise<DigestRow> => {
      try {
        const facts = await readFacts(row.sessionId)
        return { ...row, ...summarizeTimeline(facts) }
      } catch (error: unknown) {
        return { ...row, readError: messageOf(error) }
      }
    })

  const selected = selectRows(rowsWithTimeline, args.session_id, callerId)
  const filtered = args.running_only === true
    ? selected.rows.filter(row => row.openTurn || row.readError === undefined)
    : selected.rows
  const ordered = [...filtered].sort((a, b) => (b.lastAt ?? b.createdAt ?? 0) - (a.lastAt ?? a.createdAt ?? 0))

  // When the read was bounded, `ordered` only covers the examined slice; the
  // denominator must stay the full corpus or the count would understate it.
  const examinedPartially = args.session_id === undefined && rows.length > limit
  const total = examinedPartially ? Math.max(ordered.length, rows.length) : ordered.length
  const page = ordered.slice(0, limit)
  const shown = await attachTitles(query, page)

  const header = `${DIGEST_TOOL_NAME}: ${shown.length} of ${total} conversation(s)`
    + (rows.length !== total ? ` (from ${rows.length} known)` : '')
    + (args.running_only === true ? ', opened turns only' : '')
    + (examinedPartially ? ', ranked by cached title update time (falling back to creation time)' : '')
  const lines = [header, '']
  if (shown.length === 0) {
    lines.push(selected.note ?? 'nothing to show')
  } else {
    for (const row of shown) lines.push(renderRow(row))
  }
  if (total > shown.length) {
    lines.push(`... ${total - shown.length} more not shown; raise limit or filter with session_id.`)
  }
  if (examinedPartially) {
    // G9: a bounded read must not look like a complete scan.
    lines.push(`[examined] read ${ordered.length} session log(s); the remaining ${rows.length - ordered.length} were NOT examined — their last-activity time is unknown here.`)
  }
  if (selected.note !== undefined && shown.length > 0) lines.push(`(${selected.note})`)
  lines.push('')
  lines.push('rows carry the last event TYPE and time only — no message text. Use session_event_read for content.')
  // G9: surface a title-folding failure instead of letting every `(untitled)`
  // row look like a session that simply has no title.
  if (titleDiagnostic !== undefined) lines.push('[titles] ' + titleDiagnostic)
  return lines.join('\n')
}

/**
 * Build the digest tool definition.
 * @param ctx - plugin context, forwarded to the tool body so it can reach
 *   `sessionQuery` at call time (the tool outlives this function).
 */
export function buildDigestTools(ctx: Context): ToolDefinition[] {
  return [
    defineTool({
      name: DIGEST_TOOL_NAME,
      description: 'List known sessions with where each one stopped: title, short id, last-activity time, the last event type, and whether its turn is still open. Titles, ids, types and times only — never message content. Use it to find the session to resume, then session_event_read for the actual content.',
      parameters: {
        session_id: { type: 'string', description: 'Optional filter: an exact session id, an id/title substring, or "self" for the calling session.' },
        limit: { type: 'number', description: `Max rows (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).` },
        running_only: { type: 'boolean', description: 'Only rows whose last turn is still open (no closing turn/end).' },
      },
      output: OUTPUT,
      isConcurrencySafe: () => true,
      execute: async function(args, exec) {
        const callerId = (exec as { agent?: { id?: string } } | undefined)?.agent?.id
        return { text: await buildDigest(ctx, args, callerId) }
      },
    }),
  ]
}

/**
 * Register the digest tool on the plugin's context.
 * @param ctx - plugin context carrying the tool registry.
 */
export function apply(ctx: Context): void {
  const tools = ctx.get('tools') as { register(definition: ToolDefinition): () => void } | undefined
  if (tools === undefined) return
  const disposers = buildDigestTools(ctx).map(definition => tools.register(definition))
  ctx.effect(() => () => { for (const dispose of disposers) dispose() }, 's2s-digest.disposers')
}
