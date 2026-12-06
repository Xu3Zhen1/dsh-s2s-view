import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { continuationRecordDir, findSuccessor, normalizeSessionId } from '../src/continuation.ts'

/**
 * The memory plugin keeps "this session was continued into …" in its own state
 * directory. s2s reads it and writes nothing — these cases pin the read half,
 * including every way the answer can be *absent* without meaning "not continued".
 *
 * Measured context (2026-12-04): the successor carries no `parentSession`, so
 * host lineage answers with the source itself; and it is untitled, so title
 * addressing misses it. If this lookup silently reported `none`, a message to a
 * continued session would queue forever and every receipt would look healthy.
 */

const BARE = '8427f425-24e2-49c9-822c-4c97552c5271'
const PREFIXED = 'session-' + BARE
const SUCCESSOR = 'session-c86bbc92-e555-4e7e-af95-c7e647c4ea1d'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 's2s-cont-'))
}

/** The plugin keys the file by sha256 of whichever spelling it wrote. */
function writeRecord(dir: string, key: string, record: object): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, createHash('sha256').update(key).digest('hex') + '.json'), JSON.stringify(record))
}

describe('continuation — reading the memory plugin\'s successor record', () => {
  it('★ reports the recorded successor, and accepts either id spelling', () => {
    const dir = tempDir()
    try {
      writeRecord(dir, BARE, { from: BARE, to: SUCCESSOR, successorFormat: 'raw', status: 'done', at: 1796368125513 })
      // The record was keyed by the bare uuid; the caller may hold either form.
      expect(findSuccessor(BARE, { dir })).toEqual({ kind: 'done', successorId: SUCCESSOR, at: 1796368125513 })
      expect(findSuccessor(PREFIXED, { dir })).toEqual({ kind: 'done', successorId: SUCCESSOR, at: 1796368125513 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('★ finds a record whose file name it did not guess (scan fallback)', () => {
    const dir = tempDir()
    try {
      // A key s2s cannot predict: the plugin wrote it under some other spelling.
      writeRecord(dir, 'some-other-key-entirely', { from: BARE, to: SUCCESSOR, status: 'done' })
      expect(findSuccessor(PREFIXED, { dir })).toEqual({ kind: 'done', successorId: SUCCESSOR })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('★ an in-progress continuation is its own answer, not "no successor"', () => {
    const dir = tempDir()
    try {
      writeRecord(dir, BARE, { from: BARE, status: 'pending', token: 't', at: 1796368000000 })
      // Following this would address a session that may not exist yet.
      expect(findSuccessor(BARE, { dir })).toEqual({ kind: 'pending', at: 1796368000000 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('★ "not continued", "cannot check", and "continued but unusable" stay apart', () => {
    const dir = tempDir()
    try {
      writeRecord(dir, 'someone-else', { from: 'x', to: SUCCESSOR, status: 'done' })
      // No record for this one — a real "not continued".
      expect(findSuccessor(BARE, { dir })).toEqual({ kind: 'none' })
      // `done` without a successor id was continued, but cannot be followed.
      writeRecord(dir, BARE, { from: BARE, status: 'done' })
      expect(findSuccessor(BARE, { dir })).toEqual({ kind: 'unavailable', reason: 'record-status-done-but-no-successor-id' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('★ a missing directory is "cannot check", never "was not continued"', () => {
    const missing = join(tmpdir(), 's2s-cont-does-not-exist-' + Date.now())
    const result = findSuccessor(BARE, { dir: missing })
    expect(result.kind).toBe('unavailable')
    // The reason must name the surface that failed, so it can be fixed.
    expect('reason' in result && result.reason).toContain('record-directory-unreadable')
  })

  /**
   * ★ A renamed record field must NOT read as "this session was never continued"
   * (2026-12-06).
   *
   * The reader keys on `from`/`to`. If the memory plugin renames them, every
   * record still parses, every lookup falls through, and the answer becomes
   * `none` — the follow silently stops working while every receipt looks fine.
   * That is the exact failure shape this module exists to remove, arriving
   * through the reader itself.
   *
   * So the scan witnesses the FORMAT: files that parse but carry no `from` id
   * mean "unreadable", not "absent".
   */
  it('★ records with an unrecognised shape are "cannot check", not "not continued"', () => {
    const dir = tempDir()
    try {
      // A plausible future shape: the same facts under different names.
      writeRecord(dir, 'shape-a', { source: BARE, target: SUCCESSOR, state: 'done' })
      writeRecord(dir, 'shape-b', { fromSession: BARE, toSession: SUCCESSOR, status: 'done' })
      const result = findSuccessor(BARE, { dir })
      expect(result.kind).toBe('unavailable')
      expect('reason' in result && result.reason).toContain('record-format-unrecognized')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('★ unparsable record files are "cannot check" too', () => {
    const dir = tempDir()
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'a.json'), 'not json at all')
      writeFileSync(join(dir, 'b.json'), '{"truncated":')
      const result = findSuccessor(BARE, { dir })
      expect(result.kind).toBe('unavailable')
      expect('reason' in result && result.reason).toContain('record-files-unparsable')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('★ an EMPTY directory is still a readable "not continued"', () => {
    // The guard must not turn "nothing was ever continued here" into "cannot
    // check" — that would make every first-time lookup report a fault.
    const dir = tempDir()
    try {
      mkdirSync(dir, { recursive: true })
      expect(findSuccessor(BARE, { dir })).toEqual({ kind: 'none' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /**
   * ★ A scan that stopped at the limit cannot answer either: the match may be
   * the next file. The old code broke out of the loop and returned `none`, which
   * claimed more than it had looked at.
   */
  it('★ a scan that hit its limit reports the shortfall instead of "not continued"', () => {
    const dir = tempDir()
    try {
      for (let i = 0; i < 5; i++) writeRecord(dir, 'other-' + i, { from: 'someone-else-' + i, to: SUCCESSOR, status: 'done' })
      // `scanLimit: 2` means only two of the five records get examined.
      const result = findSuccessor(BARE, { dir, scanLimit: 2 })
      expect(result.kind).toBe('unavailable')
      expect('reason' in result && result.reason).toContain('record-scan-limit-reached')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('normalizes the `session-` prefix for comparison only', () => {
    expect(normalizeSessionId(PREFIXED)).toBe(BARE)
    expect(normalizeSessionId(BARE)).toBe(BARE)
  })

  it('the default directory is the plugin\'s, under DSH_HOME when set', () => {
    const previous = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = 'C:\\fake-home'
      expect(continuationRecordDir()).toBe(join('C:\\fake-home', 'memory', 'auto-continue-done.d'))
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })
})