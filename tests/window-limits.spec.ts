/**
 * 0b / 0a: the two windowing defects that made a class of deliveries
 * permanently unreachable, and the criteria that can see them.
 *
 * Why its own spec: these are not recovery cases but *window* cases. Both came
 * from a bound that looked correct and silently dropped work on the far side of
 * it, and both were invisible from outside because the bound never reported
 * itself.
 *
 * The criteria are written to be false in BOTH states, before the fix and after
 * it. A criterion that only fails on the unfixed code proves the fix was needed;
 * it never proves the fix is right, and it cannot catch a change in the wrong
 * direction that happens to cross the same threshold.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import * as sqliteStorage from '@deepseek-ai/dsh-storage-sqlite'
import { readSessionLog } from '../src/history.ts'
import { S2sLedger } from '../src/ledger.ts'

const dirs: string[] = []
const disposers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const dispose of disposers.splice(0)) {
    try { await dispose() } catch { /* cleanup must not mask the real result */ }
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

/** One log entry in the shape readSessionLog parses. */
function entry(msgId: string, seq: number) {
  return {
    type: 'user/message',
    seq,
    time: 0,
    data: {
      source: { kind: 'dsh-s2s' },
      content: [{ text: '[s2s message] msgId=' + msgId + ' from=alice to=sess' + String.fromCharCode(10) + 'body' }],
    },
  }
}

/** A bare context with an in-memory sessionQuery returning the given events. */
function ctxReturning(events: unknown[]) {
  const ctx = new Context()
  ctx.logger.warn = vi.fn() as never
  ctx.provide('sessionQuery', {
    async readSession() {
      return { events }
    },
  } as never)
  return ctx
}

describe('0b - the session-log scan window', () => {
  /**
   * The defect as a criterion.
   *
   * The log is append-only and the scan walked it from the front, so a
   * 200-delivery window froze at the first 200 ever written: every delivery
   * after them was invisible to reconcile forever. Measured on the live ledger:
   * b0fed230 held 290 s2s deliveries, reconcile reported
   * '200 deliver(ies) visible', and 90 rows sat at inboxed with no reason any
   * report could show.
   *
   * The assertion names the newest ids rather than only a count: a count alone
   * would also pass for a scan that returned 200 of the wrong 200.
   */
  it('anchors the window on the NEWEST deliveries, not the oldest', async () => {
    // 5201 deliveries with a 5000 window: the window MUST truncate, so the
    // direction is what decides which end survives. Without the overflow this
    // case cannot see direction at all -- measured: a forward scan over 290
    // entries (under the limit) passed it, so it was testing the limit, not the
    // anchor, and its name was a promise the assertion did not keep.
    const events = Array.from({ length: 5201 }, (_, i) => entry('m-' + String(i).padStart(4, '0'), i + 1))
    const read = await readSessionLog(ctxReturning(events), 'sess-1')

    expect(read).toBeDefined()
    const ids = (read?.entries ?? []).map((e) => e.msgId)
    expect(read?.entries.length).toBe(5000)
    expect(read?.dropped).toBe(201)
    // The newest is kept, the oldest is what fell out -- this is the anchor.
    expect(ids).toContain('m-5200')
    expect(ids).not.toContain('m-0000')
    // And the live-resolvable case: at 290 (under any limit) nothing is dropped,
    // so the 201st delivery onward being visible is asserted without truncation
    // also being in play.
    const live = await readSessionLog(
      ctxReturning(Array.from({ length: 290 }, (_, i) => entry('m-' + String(i).padStart(3, '0'), i + 1))),
      'sess-1',
    )
    expect(live?.entries.length).toBe(290)
    expect(live?.dropped).toBe(0)
  })

  /**
   * Truncation must be REPORTED, not inferred.
   *
   * This is the half that keeps the fix from rotting: raising the limit alone
   * moves the cliff, and the next overflow would be as silent as this one was.
   * dropped is the difference between 'the log holds these N' and 'I stopped
   * reading at N'.
   */
  it('reports how many deliveries fell outside the window (0 = whole log read)', async () => {
    const small = await readSessionLog(ctxReturning([entry('m-1', 1), entry('m-2', 2)]), 'sess-1')
    // Both directions of one field: a complete read says 0, so a truncated read
    // reporting 0 is a real failure rather than a missing-value coincidence.
    expect(small?.dropped).toBe(0)
    expect(small?.entries.length).toBe(2)

    const big = await readSessionLog(
      ctxReturning(Array.from({ length: 5001 }, (_, i) => entry('m-' + String(i), i + 1))),
      'sess-1',
    )
    // 5001 written, window 5000, so exactly one is dropped and it is the oldest.
    expect(big?.entries.length).toBe(5000)
    expect(big?.dropped).toBe(1)
    expect(big?.entries[0]?.msgId).toBe('m-1')
  })

  /**
   * An unreadable log must stay undefined, not become an empty
   * { entries: [], dropped: 0 }. The two mean opposite things ('I could not
   * look' vs 'I looked and there is nothing'), and collapsing them would re-arm
   * the unreadableSince / zombie machinery on every mount-less deployment.
   */
  it('an unreadable log stays undefined, never an empty result', async () => {
    const ctx = new Context()
    ctx.logger.warn = vi.fn() as never
    ctx.provide('sessionQuery', {
      async readSession() {
        throw new Error('boom')
      },
    } as never)
    expect(await readSessionLog(ctx, 'sess-1')).toBeUndefined()
  })
})

describe('0a - the sweep rotates its window', () => {
  async function openLedger() {
    const root = await mkdtemp(join(tmpdir(), 's2s-window-'))
    dirs.push(root)
    const ctx = new Context()
    ctx.logger.warn = vi.fn() as never
    await ctx.plugin(Storage)
    await ctx.plugin(sqliteStorage as never, { path: join(root, 'storage.db') } as never)
    const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
    ctx.storage.mount('domain', facility)
    ctx.provide('storageDomain', facility as never)
    const reads: string[] = []
    ctx.provide('sessionQuery', {
      async readSession(sessionId: string) {
        reads.push(sessionId)
        // A readable but empty log: the row stays inboxed, which is the
        // permanently-unreachable shape that caused the starvation.
        return { events: [] }
      },
    } as never)
    const ledger = new S2sLedger(ctx, { timerIntervalMs: 0 })
    await ledger.open()
    disposers.push(async () => {
      await ledger.close()
      await ctx.fiber.dispose()
    })
    return { ledger, reads }
  }

  /**
   * The defect as a criterion.
   *
   * [...targets].slice(0, maxSessionsPerRequest) over a table-ordered Set is a
   * STABLE window: the same first 8 targets every hour. Measured: 33 targets
   * held non-terminal rows, 8 were examined, and those 8 were exactly the ones
   * that could never advance. A permanently unreachable row never leaves the
   * target set, so it held its slot and starved the other 25 (233 rows).
   *
   * The fixture is built here on purpose. Using the live stuck rows would make
   * the criterion die the moment 0a and 0b land: they would advance, the set
   * would shrink, and a criterion that can only fail on data that no longer
   * exists is silently green -- worse than being wrong, because it looks
   * healthy.
   */
  it('33 stuck targets are all reached within ceil(33/8)=5 passes (fixture built here)', async () => {
    const { ledger, reads } = await openLedger()
    const targetCount = 33
    for (let i = 0; i < targetCount; i += 1) {
      const suffix = String(i).padStart(2, '0')
      await ledger.record({ msgId: 'm-' + suffix, from: 'alice', to: 'sess-' + suffix, text: 'x' })
      await ledger.markInboxed('m-' + suffix, 'sess-' + suffix)
    }

    expect(ledger.sweepStatus.targets).toBe(targetCount)
    expect(ledger.sweepStatus.window).toBe(8)

    const seen = new Set<string>()
    const passes = Math.ceil(targetCount / ledger.sweepStatus.window)
    for (let pass = 0; pass < passes; pass += 1) {
      reads.length = 0
      await ledger.tick({ now: 1000 + pass })
      for (const id of reads) seen.add(id)
    }

    // Both directions: every target was reached at some point,
    for (let i = 0; i < targetCount; i += 1) {
      expect(seen.has('sess-' + String(i).padStart(2, '0'))).toBe(true)
    }
    // and the cursor moved, which is the mechanism and not a side effect.
    expect(ledger.sweepStatus.nextSweepFrom).not.toBe(0)
  })

  /**
   * A single pass must still respect the bound. Without this, 'everything is
   * reached' could be satisfied by reconciling all 33 at once, which would pass
   * the rotation test while reintroducing the unprotected full scan that the
   * bound exists to prevent.
   */
  it('one pass still examines at most maxSessionsPerRequest targets', async () => {
    const { ledger, reads } = await openLedger()
    for (let i = 0; i < 20; i += 1) {
      const suffix = String(i).padStart(2, '0')
      await ledger.record({ msgId: 'm-' + suffix, from: 'alice', to: 'sess-' + suffix, text: 'x' })
      await ledger.markInboxed('m-' + suffix, 'sess-' + suffix)
    }
    reads.length = 0
    await ledger.tick({ now: 1000 })
    expect(reads.length).toBe(8)
    expect(ledger.sweepStatus.nextSweepFrom).toBe(8)
  })
})