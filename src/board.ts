/**
 * The session blackboard: one durable JSON file of posts, each filed under a
 * namespaced topic.
 *
 * Ported from `dsh-call-session@0.1.8`'s `lib/board-store.mjs`: the data model
 * (`{ version, updatedAt, posts }`), the reserved-topic rule and the tmp+rename
 * write. That plugin's web route and host gateway are deliberately left out;
 * what remains is the part that persists posts.
 *
 * Concurrency contract: every read-modify-write runs on one promise chain, and
 * each mutation may name the `rev()` it was computed from. A stale
 * `expectedRev` is refused with a reason instead of overwriting the post
 * another writer added.
 * @module dsh-s2s/board
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Format version of the board file this module writes. */
export const BOARD_VERSION = 1

/**
 * Posts a board holds before `post()` refuses new ones.
 *
 * Mirrors the source's `options.maxPosts || 200`. The source evicted the oldest
 * post silently once full; here the cap produces a refusal, because a dropped
 * post is a lost answer and the caller must be told which one went.
 */
export const MAX_BOARD_POSTS = 200

/** Newest-first page size when `list()` is not given a limit (the source's default). */
export const DEFAULT_LIST_LIMIT = 20

/** Hard ceiling on `list()`'s limit, as in the source. */
export const MAX_LIST_LIMIT = 100

/**
 * Topic prefixes that belong to the in-memory telemetry domain (the source's
 * telemetry ADRs) and must never be persisted as posts.
 */
export const RESERVED_TOPIC_PREFIXES: readonly string[] = Object.freeze(['telemetry:', 'call:', 'sys:'])

/**
 * One posted item.
 *
 * Only the fields this port owns are typed. A record loaded from a board shared
 * with another writer keeps its other keys (`tags`, `authorSessionId`,
 * `expiresAt`, `metadata`, …) through the spread in `normalize`, so a rewrite
 * never silently strips them.
 */
export interface BoardPost {
  /** `post-<epoch ms>-<6 base36>`, the source's id shape. */
  readonly id: string
  /** Namespaced topic, e.g. `task:pelican-svg`. */
  readonly topic: string
  readonly content: string
  /** Optional author label, preserved verbatim. */
  readonly author?: string
  /**
   * The request this post answers, preserved verbatim — same name, same case.
   * A reply-return loop keys on this value, so it is never normalized here.
   */
  readonly requestId?: string
  /** ISO timestamp, as the source wrote it. */
  readonly createdAt: string
  /** Epoch ms of the same instant; sort key for `list()`. */
  readonly createdAtMs: number
  /** `active`, `archived`, or whatever a foreign writer put there. */
  readonly status: string
}

/**
 * A refusal: the operation did not happen and says why.
 *
 * Every method that can decline returns this instead of throwing, so a caller
 * can branch on `isBoardRefusal()` rather than on a caught exception.
 */
export interface BoardRefusal {
  readonly ok: false
  readonly reason: string
}

/** What a mutating method returns: the post it wrote, or a refusal. */
export type BoardOutcome = BoardPost | BoardRefusal

/** The board as `read()` hands it out. */
export interface BoardState {
  readonly version: number
  /** ISO time of the last write; `''` when no board file has been written yet. */
  readonly updatedAt: string
  readonly posts: BoardPost[]
  /**
   * Set when the file could not be used as-is: malformed JSON, unreadable, or
   * entries this module had to drop. `read()` reports it instead of throwing.
   */
  readonly warning?: string
}

/** Arguments to `post()`. */
export interface BoardPostInput {
  readonly topic: string
  readonly content: string
  readonly author?: string
  /** Preserved verbatim when present; see {@link BoardPost.requestId}. */
  readonly requestId?: string
  /**
   * The `rev()` this post was computed from. When the file no longer has that
   * rev, the post is refused rather than appended to a board someone else moved.
   */
  readonly expectedRev?: string
}

/** A mutation pinned to the board revision it was computed from. */
export interface BoardMutation {
  readonly expectedRev?: string
}

/** Filters for `list()`. */
export interface BoardListOptions {
  /** Exact topic or topic prefix, matched case-insensitively as the source does. */
  readonly topic?: string
  /** Page size; defaults to {@link DEFAULT_LIST_LIMIT}, capped at {@link MAX_LIST_LIMIT}. */
  readonly limit?: number
  /** Lifecycle filter; defaults to `'active'` (the source's default), `'all'` skips it. */
  readonly status?: string
}

/** Constructor options; `maxPosts` mirrors the source's option of the same name. */
export interface S2sBoardOptions {
  readonly maxPosts?: number
}

/** What one load of the file produced: the state, its rev, and whether it was readable. */
interface LoadedBoard {
  readonly state: BoardState
  readonly rev: string
  /**
   * False when the file exists but could not be read (an IO error, not a parse
   * error). Writes are then refused: overwriting bytes we could not read would
   * destroy a board we know nothing about.
   */
  readonly readable: boolean
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Digest of "no bytes": the sentinel `rev()` returns before a file exists. */
const EMPTY_REV = sha256(new Uint8Array(0))

function refuse(reason: string): BoardRefusal {
  return { ok: false, reason }
}

/** True for a refusal, so callers can narrow `BoardOutcome` without catching. */
export function isBoardRefusal(value: BoardPost | BoardRefusal): value is BoardRefusal {
  return (value as { ok?: unknown }).ok === false
}

function shortRev(rev: string): string {
  return rev.slice(0, 8)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The reserved-topic rule, ported verbatim in behaviour from the source's
 * `isReservedTopic()`: a reserved prefix anywhere in the namespace, the bare
 * namespace names, and the telemetry sub-topics.
 *
 * @param topic - candidate topic; non-strings are simply not reserved.
 * @returns the rule that matched, or `undefined`.
 */
function reservedMatch(topic: string): string | undefined {
  const t = topic.trim().toLowerCase()
  if (t === '') return undefined
  for (const prefix of RESERVED_TOPIC_PREFIXES) {
    if (t.startsWith(prefix)) return prefix
  }
  if (t === 'telemetry' || t === 'call' || t === 'sys') return t
  if (t === 'task:telemetry' || t.startsWith('task:telemetry:')) return 'task:telemetry'
  if (t.endsWith(':telemetry')) return ':telemetry'
  if (t.endsWith(':call')) return ':call'
  return undefined
}

/** True when a topic belongs to the in-memory telemetry domain. */
export function isReservedTopic(topic: unknown): boolean {
  return typeof topic === 'string' && reservedMatch(topic) !== undefined
}

/** The readable refusal for a reserved topic, naming the rule that matched. */
export function reservedTopicReason(topic: string): string {
  const match = reservedMatch(topic)
  return `Topic ${JSON.stringify(topic)} is reserved for in-memory telemetry (${match ?? 'reserved namespace'}); the blackboard does not persist it.`
}

/** Validation for `post()`; the returned string is the refusal reason. */
function inputRefusal(input: BoardPostInput): string | undefined {
  if (typeof input !== 'object' || input === null) return 'post needs an object with topic and content'
  if (typeof input.topic !== 'string' || input.topic.trim() === '') return 'post needs a non-empty topic string'
  if (isReservedTopic(input.topic)) return reservedTopicReason(input.topic)
  if (typeof input.content !== 'string' || input.content === '') return 'post needs a non-empty content string'
  if (input.author !== undefined && (typeof input.author !== 'string' || input.author.trim() === '')) {
    return 'post author, when given, must be a non-empty string'
  }
  if (input.requestId !== undefined && (typeof input.requestId !== 'string' || input.requestId === '')) {
    return 'post requestId, when given, must be a non-empty string'
  }
  return undefined
}

/** Sort key: the recorded ms, else the ISO time, else epoch 0. */
function postedAtMs(post: BoardPost): number {
  if (typeof post.createdAtMs === 'number' && Number.isFinite(post.createdAtMs)) return post.createdAtMs
  const parsed = Date.parse(post.createdAt)
  return Number.isFinite(parsed) ? parsed : 0
}

/** The source's id shape: `post-<epoch ms>-<6 base36>`, retried on a collision. */
function nextId(now: number, taken: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const id = `post-${now}-${Math.random().toString(36).slice(2, 8)}`
    if (!taken.has(id)) return id
  }
  return `post-${now}-${Math.random().toString(36).slice(2, 10)}`
}

interface NormalizedBoard {
  readonly version: number
  readonly updatedAt: string
  readonly posts: BoardPost[]
  readonly problems: string[]
}

/**
 * Turn parsed JSON into a board, keeping what the source keeps.
 *
 * Mirrors the source's `hydratePosts()` + `filterDirtyPosts()`: entries without
 * an id or topic are skipped, posts on a reserved topic are dropped, and a
 * later duplicate id does not shadow the first. Problems are collected so
 * `read()` can report them; nothing here throws.
 */
function normalize(parsed: unknown): NormalizedBoard {
  const problems: string[] = []
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { version: BOARD_VERSION, updatedAt: '', posts: [], problems: ['it is not a JSON object'] }
  }
  const record = parsed as Record<string, unknown>
  const version = typeof record.version === 'number' ? record.version : BOARD_VERSION
  if (version !== BOARD_VERSION) problems.push(`version ${version} is not ${BOARD_VERSION}`)
  const updatedAt = typeof record.updatedAt === 'string' ? record.updatedAt : ''
  if (!Array.isArray(record.posts)) {
    return { version, updatedAt, posts: [], problems: [...problems, 'it has no posts array'] }
  }

  const posts: BoardPost[] = []
  const seen = new Set<string>()
  let unreadable = 0
  let dirty = 0
  for (const entry of record.posts) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      unreadable += 1
      continue
    }
    const raw = entry as Record<string, unknown>
    const id = typeof raw.id === 'string' ? raw.id : ''
    const topic = typeof raw.topic === 'string' ? raw.topic : ''
    if (id === '' || topic === '') {
      unreadable += 1
      continue
    }
    if (isReservedTopic(topic)) {
      dirty += 1
      continue
    }
    if (seen.has(id)) {
      unreadable += 1
      continue
    }
    seen.add(id)
    posts.push({
      // Fields this port does not own stay on the record: a shared board is
      // rewritten whole, and dropping a foreign field would lose data.
      ...raw,
      id,
      topic,
      content: typeof raw.content === 'string' ? raw.content : '',
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
      createdAtMs: typeof raw.createdAtMs === 'number' ? raw.createdAtMs : 0,
      status: typeof raw.status === 'string' ? raw.status : '',
    })
  }
  if (dirty > 0) problems.push(`dropped ${dirty} post(s) on a reserved topic`)
  if (unreadable > 0) problems.push(`skipped ${unreadable} unreadable post entr(ies)`)
  return { version, updatedAt, posts, problems }
}

/**
 * The durable board over exactly one JSON file.
 *
 * The file is the whole state: `read()` re-reads it every time, so a second
 * process writing the same path is visible instead of hidden behind memory.
 */
export class S2sBoard {
  /** Absolute or relative path of the board file. */
  readonly file: string
  private readonly maxPostCount: number
  /**
   * One promise chain, not a lock library: each pass appends itself and awaits
   * its predecessor, so read-modify-write passes run strictly one at a time in
   * arrival order. The tail is deliberately not reset on failure — a rejected
   * link must not swallow the passes queued behind it.
   */
  private tail: Promise<unknown> = Promise.resolve()

  constructor(file: string, options: S2sBoardOptions = {}) {
    this.file = file
    const requested = options.maxPosts
    this.maxPostCount =
      typeof requested === 'number' && Number.isInteger(requested) && requested > 0 ? requested : MAX_BOARD_POSTS
  }

  /** Posts this board accepts before `post()` refuses (default {@link MAX_BOARD_POSTS}). */
  get cap(): number {
    return this.maxPostCount
  }

  /**
   * Read the board; never throws.
   *
   * A missing file is an empty board (nothing to repair on disk: the first
   * successful write creates it). A malformed file is also an empty board, with
   * `warning` saying why — the bytes are left alone until a write replaces them.
   */
  async read(): Promise<BoardState> {
    return (await this.load()).state
  }

  /**
   * sha256 of the file's exact bytes, for compare-and-swap.
   *
   * Before the file exists this is the digest of zero bytes, so a caller can
   * still pass it as `expectedRev` for "the board I read was empty".
   */
  async rev(): Promise<string> {
    return (await this.load()).rev
  }

  /**
   * Append one post.
   *
   * Refuses (with a reason) instead of throwing for: a reserved topic, a bad
   * argument, a stale `expectedRev`, a full board, or a file that could not be
   * read. The refusal never writes, so the file stays byte-identical.
   */
  async post(input: BoardPostInput): Promise<BoardOutcome> {
    return this.serialize(async () => {
      const invalid = inputRefusal(input)
      if (invalid !== undefined) return refuse(invalid)
      const loaded = await this.load()
      const blocked = this.casRefusal(input.expectedRev, loaded)
      if (blocked !== undefined) return blocked
      if (loaded.state.posts.length >= this.maxPostCount) return refuse(capReason(this.maxPostCount))

      const now = Date.now()
      const taken = new Set(loaded.state.posts.map(existing => existing.id))
      const post: BoardPost = {
        id: nextId(now, taken),
        topic: input.topic,
        content: input.content,
        ...(input.author === undefined ? {} : { author: input.author }),
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        createdAt: new Date(now).toISOString(),
        createdAtMs: now,
        status: 'active',
      }
      return this.commit(
        { ...loaded.state, updatedAt: post.createdAt, posts: [...loaded.state.posts, post] },
        post,
      )
    })
  }

  /**
   * Newest first.
   *
   * `topic` matches exactly or as a prefix (case-insensitive), `status`
   * defaults to `'active'` — both as the source's `list()` does. Ties on
   * `createdAtMs` fall back to file order, newest appended last, so a burst of
   * posts within one millisecond still reads newest-first.
   */
  async list(options: BoardListOptions = {}): Promise<BoardPost[]> {
    const loaded = await this.load()
    const status = options.status ?? 'active'
    const needle = typeof options.topic === 'string' ? options.topic.trim().toLowerCase() : ''
    const limit =
      typeof options.limit === 'number' && options.limit > 0
        ? Math.min(Math.floor(options.limit), MAX_LIST_LIMIT)
        : DEFAULT_LIST_LIMIT

    const matched: { post: BoardPost; index: number }[] = []
    loaded.state.posts.forEach((post, index) => {
      if (status !== 'all' && post.status !== status) return
      if (needle !== '') {
        const topic = post.topic.toLowerCase()
        if (topic !== needle && !topic.startsWith(needle)) return
      }
      matched.push({ post, index })
    })
    matched.sort((a, b) => postedAtMs(b.post) - postedAtMs(a.post) || b.index - a.index)
    return matched.slice(0, limit).map(entry => entry.post)
  }

  /**
   * Archive one post by id — the source's `clear({ id, action: 'archive' })`.
   *
   * Archived posts stay in the file (nothing is destroyed) and drop out of
   * `list()`'s default `'active'` view.
   */
  async close(postId: string, options: BoardMutation = {}): Promise<BoardOutcome> {
    return this.serialize(async () => {
      const loaded = await this.load()
      const blocked = this.casRefusal(options.expectedRev, loaded)
      if (blocked !== undefined) return blocked
      const index = loaded.state.posts.findIndex(post => post.id === postId)
      const current = loaded.state.posts[index]
      if (current === undefined) return refuse(notFoundReason(postId))
      if (current.status === 'archived') {
        return refuse(`Post ${JSON.stringify(postId)} is already archived.`)
      }
      const closed: BoardPost = { ...current, status: 'archived' }
      const posts = [...loaded.state.posts]
      posts[index] = closed
      return this.commit({ ...loaded.state, updatedAt: new Date().toISOString(), posts }, closed)
    })
  }

  /**
   * Drop one post by id — the source's `clear({ id, action: 'delete' })`.
   *
   * Returns the record that was removed, so the caller can report what it took.
   */
  async remove(postId: string, options: BoardMutation = {}): Promise<BoardOutcome> {
    return this.serialize(async () => {
      const loaded = await this.load()
      const blocked = this.casRefusal(options.expectedRev, loaded)
      if (blocked !== undefined) return blocked
      const index = loaded.state.posts.findIndex(post => post.id === postId)
      const removed = loaded.state.posts[index]
      if (removed === undefined) return refuse(notFoundReason(postId))
      const posts = loaded.state.posts.filter((_, position) => position !== index)
      return this.commit({ ...loaded.state, updatedAt: new Date().toISOString(), posts }, removed)
    })
  }

  /**
   * Run one read-modify-write pass with exclusive access to the board.
   *
   * @param fn - the pass; its result is returned to the caller.
   * @returns whatever `fn` returns, after all earlier passes have settled.
   */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn)
    // Keep the chain alive without letting one failure reject the next link.
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * The stale-rev check, plus the "file was unreadable" gate.
   *
   * Serialization alone would leave one hole: a caller that reads a board,
   * awaits something slow, and then writes still reverts whatever happened in
   * between. The rev check makes the guarantee local to the write rather than a
   * property of every caller remembering to queue.
   */
  private casRefusal(expectedRev: string | undefined, loaded: LoadedBoard): BoardRefusal | undefined {
    if (!loaded.readable) {
      return refuse(
        `Board file ${this.file} could not be read (${loaded.state.warning ?? 'unknown error'}); refusing to overwrite it.`,
      )
    }
    if (expectedRev === undefined || expectedRev === loaded.rev) return undefined
    return refuse(
      `Board changed since expectedRev ${shortRev(expectedRev)} (now ${shortRev(loaded.rev)}); refusing to overwrite the post another writer added.`,
    )
  }

  /** Persist `next`, returning `outcome` only if the write really happened. */
  private async commit(next: BoardState, outcome: BoardOutcome): Promise<BoardOutcome> {
    try {
      await this.write(next)
      return outcome
    } catch (error) {
      return refuse(`Board write failed (${messageOf(error)}); nothing was recorded in ${this.file}.`)
    }
  }

  /** Atomic replace: temp file in the same directory, then one rename. */
  private async write(next: BoardState): Promise<void> {
    const payload = JSON.stringify(
      { version: BOARD_VERSION, updatedAt: next.updatedAt, posts: next.posts },
      null,
      2,
    )
    await mkdir(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`
    try {
      await writeFile(tmp, payload, 'utf8')
      await rename(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
  }

  /** Read the file once, producing the state, the rev of the same bytes, and readability. */
  private async load(): Promise<LoadedBoard> {
    let bytes: Buffer
    try {
      bytes = await readFile(this.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { state: emptyState(), rev: EMPTY_REV, readable: true }
      }
      return {
        state: emptyState(`board file ${this.file} could not be read: ${messageOf(error)}`),
        rev: EMPTY_REV,
        readable: false,
      }
    }

    const rev = sha256(bytes)
    const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return {
        state: emptyState(`board file ${this.file} is malformed (${messageOf(error)})`),
        rev,
        readable: true,
      }
    }
    const normalized = normalize(parsed)
    const posts = normalized.posts
    return {
      state:
        normalized.problems.length === 0
          ? { version: normalized.version, updatedAt: normalized.updatedAt, posts }
          : {
              version: normalized.version,
              updatedAt: normalized.updatedAt,
              posts,
              warning: `board file ${this.file}: ${normalized.problems.join('; ')}`,
            },
      rev,
      readable: true,
    }
  }
}

function emptyState(warning?: string): BoardState {
  return warning === undefined
    ? { version: BOARD_VERSION, updatedAt: '', posts: [] }
    : { version: BOARD_VERSION, updatedAt: '', posts: [], warning }
}

function capReason(cap: number): string {
  return `Board is at its cap (${cap} post(s)); this post was refused rather than dropping the oldest one. Archive or remove a post first.`
}

function notFoundReason(postId: string): string {
  return `No post ${JSON.stringify(postId)} on the board.`
}