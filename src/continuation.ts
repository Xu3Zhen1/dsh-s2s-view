/**
 * Successor lookup for **continued** sessions (memory-plugin bridge).
 *
 * ★ Why this exists (measured 2026-12-04, gochat):
 *
 * The auto-memory plugin continues a session into a NEW one (B -> B1). That
 * relation is real and durable, but it lives in **the memory plugin's own state
 * directory**, not in anything s2s was reading:
 *
 *   ~/.dsh/memory/auto-continue-done.d/<sha256(sourceId)>.json
 *   { "from": "<bare uuid>", "to": "session-<uuid>", "successorFormat": "raw",
 *     "status": "done", "at": <epoch ms> }
 *
 * Everything s2s addressed by was blind to it, in three independent ways:
 *
 *   1. **Host lineage does not contain it.** The continuation session's header
 *      carries no `parentSession` (measured: `{"type":"session",…,
 *      "delegationDepth":0}`), and only 5 of 177 sessions on this machine have
 *      one at all — those 5 are NOT in the continuation records, i.e.
 *      `parentSession` means a different relation (subagent / derivation).
 *      `lineage.ts` is built on `traceSession()`, so `s2s_latest` answers with
 *      the source itself: `s2s_latest(8427f425…)` -> `8427f425…`,
 *      `candidateCount=1`, `lineage complete=true`.
 *   2. **Titles do not survive it.** The successor above is `(untitled)`, and a
 *      continuation usually renames the new session ("接续 #N · …"). Title
 *      addressing — s2s's primary surface — cannot reach it.
 *   3. **The source stays addressable.** B keeps its id and title and goes
 *      `dormant`, so a message to "B" still resolves, still queues, and the
 *      receipt still says the agent accepted it. **The failure is silent.**
 *
 * So this module answers one question — *"was this session continued, and
 * into what?"* — by reading that directory, and nothing else. It never writes,
 * never mutates the other plugin's state, and degrades to `none`/`unavailable`
 * rather than guessing.
 *
 * Two shapes of id are in play and they must not be conflated: records store
 * `from` as a **bare uuid** and `to` as **`session-<uuid>`**. Lookups therefore
 * try both spellings, and the fallback scan compares normalised ids. (The same
 * mismatch cost s2s a false "no live agent" earlier the same day.)
 *
 * @module dsh-s2s/continuation
 */

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The answer to "was this session continued?". Each arm is a different fact. */
export type S2sSuccessorResult =
  /** No record for this session: it was not continued (or the plugin never ran). */
  | { readonly kind: 'none' }
  /** A continuation is in progress; `to` may not be known yet, so nothing to follow. */
  | { readonly kind: 'pending'; readonly at?: number }
  /** Continued, and the successor's identity is recorded. */
  | { readonly kind: 'done'; readonly successorId: string; readonly at?: number }
  /** The question could not be asked (no directory, unreadable, malformed). */
  | { readonly kind: 'unavailable'; readonly reason: string }

/** The directory the memory plugin keeps `continuedSource` records in. */
export function continuationRecordDir(): string {
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME
    : process.env.DSH_DATA_DIR !== undefined && process.env.DSH_DATA_DIR.trim().length > 0
      ? process.env.DSH_DATA_DIR
      : join(homedir(), '.dsh')
  return join(home, 'memory', 'auto-continue-done.d')
}

/** Ids arrive with or without the `session-` prefix; comparisons use neither. */
export function normalizeSessionId(id: string): string {
  return id.startsWith('session-') ? id.slice('session-'.length) : id
}

interface SuccessorRecord {
  readonly from?: unknown
  readonly to?: unknown
  readonly status?: unknown
  readonly at?: unknown
}

function readRecord(path: string): SuccessorRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object') return undefined
    return parsed as SuccessorRecord
  } catch {
    // An absent or malformed record is "no answer", never "no successor".
    return undefined
  }
}

function fromRecord(record: SuccessorRecord): S2sSuccessorResult {
  const at = typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : undefined
  if (record.status === 'pending') {
    // A reservation exists but the successor may not exist yet. Following it
    // would address a session that is not there; report the state instead.
    return at === undefined ? { kind: 'pending' } : { kind: 'pending', at }
  }
  if (record.status !== 'done') return { kind: 'none' }
  if (typeof record.to !== 'string' || record.to.trim().length === 0) {
    // `done` without `to` cannot be followed; that is not the same as "none",
    // because the session WAS continued.
    return { kind: 'unavailable', reason: 'record-status-done-but-no-successor-id' }
  }
  return at === undefined
    ? { kind: 'done', successorId: record.to }
    : { kind: 'done', successorId: record.to, at }
}

/**
 * Look one session up.
 *
 * Order: the two exact file names (bare id, then `session-`-prefixed), then a
 * bounded directory scan comparing normalised `from`. The scan exists because
 * the file is keyed by sha256 of **whatever spelling the plugin wrote** — and
 * that spelling is not something this side may assume.
 *
 * @param sessionId - the session that may have been continued.
 * @param options.dir - record directory; defaults to {@link continuationRecordDir}.
 *   Injectable so a test never touches the real plugin state.
 */
export function findSuccessor(sessionId: string, options: { dir?: string, scanLimit?: number } = {}): S2sSuccessorResult {
  const dir = options.dir ?? continuationRecordDir()
  const bare = normalizeSessionId(sessionId)
  if (bare.length === 0) return { kind: 'none' }

  const candidates = [bare, 'session-' + bare]
  for (const form of candidates) {
    const path = join(dir, createHash('sha256').update(form).digest('hex') + '.json')
    const record = readRecord(path)
    if (record !== undefined) return fromRecord(record)
  }

  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    // No directory: the memory plugin is not installed here, so "this session
    // was not continued" is not something that can be asserted either way.
    return { kind: 'unavailable', reason: 'record-directory-unreadable: ' + String((error as Error)?.message ?? error) }
  }

  const limit = options.scanLimit ?? 500
  let scanned = 0
  // ★ "no record for this session" and "I cannot read these records" are two
  // different facts, and collapsing them was a silent-failure hazard
  // (2026-12-06).
  //
  // The reader keys on `from`/`to`. If the memory plugin ever renames those
  // fields, every record would still parse — and every lookup would answer
  // `none`, i.e. "this session was never continued". The follow would stop
  // working while everything looked healthy, which is precisely the failure
  // shape the whole feature exists to remove.
  //
  // So the scan now witnesses the FORMAT, not just the data:
  //   - some record carries a `from` id        ⇒ the format is readable ⇒ `none`
  //     is a real answer when ours is not among them
  //   - files parse but NONE has a `from` id   ⇒ unrecognised format ⇒ unavailable
  //   - files exist but none parses            ⇒ unreadable files  ⇒ unavailable
  //   - no files at all                        ⇒ empty dir ⇒ `none` (nothing was
  //     ever continued here; that IS a readable answer)
  let parsed = 0
  let recognised = 0
  let jsonFiles = 0
  let hitLimit = false
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    jsonFiles += 1
    if (scanned >= limit) {
      hitLimit = true
      continue
    }
    scanned += 1
    const record = readRecord(join(dir, name))
    if (record === undefined) continue
    parsed += 1
    if (typeof record.from !== 'string') continue
    recognised += 1
    if (normalizeSessionId(record.from) !== bare) continue
    return fromRecord(record)
  }
  // Not having looked at every record makes `none` an unearned claim: the match
  // could be one file further on. Say which part was examined.
  if (hitLimit) {
    return {
      kind: 'unavailable',
      reason: 'record-scan-limit-reached: examined ' + scanned + ' of ' + jsonFiles + ' record file(s)'
        + ' — a successor beyond the limit would be missed, so "not continued" is NOT safe here',
    }
  }
  if (recognised > 0) return { kind: 'none' }
  if (parsed > 0) {
    return {
      kind: 'unavailable',
      reason: 'record-format-unrecognized: ' + parsed + ' record file(s) parsed but none carries a "from" session id'
        + ' — the memory plugin may have changed its record shape; a "not continued" answer is NOT safe here',
    }
  }
  if (jsonFiles > 0) {
    return {
      kind: 'unavailable',
      reason: 'record-files-unparsable: ' + jsonFiles + ' .json file(s) present but none could be parsed',
    }
  }
  return { kind: 'none' }
}