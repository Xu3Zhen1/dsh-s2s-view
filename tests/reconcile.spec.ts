import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import * as sqliteStorage from '@deepseek-ai/dsh-storage-sqlite'
import { S2sLedger } from '../src/ledger.ts'
import { LEDGER_LIMITS, TERMINAL_STATUSES } from '../src/ledger-schema.ts'

/**
 * T7: reconcile advances a row to `landed` by reading the **target's log**.
 *
 * The invariant this file exists to protect: s2s's own bookkeeping (`inboxed`)
 * is only our side of the story — the truth of a delivery is the target's log,
 * and `landedSeq` means "the `seq` of the target-log `user/message` that matched
 * this `msgId`". These tests drive that with a fake log so the mapping is
 * checked directly rather than inferred from a live session.
 */

const dirs: string[] = []
const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  // Close ledgers before removing their directories: an open sqlite handle makes
  // `rm` fail EBUSY, which surfaces as a red test pointing at cleanup rather
  // than at the code under test.
  for (const dispose of disposers.splice(0)) {
    try { await dispose() } catch { /* cleanup must not mask the real result */ }
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

/** One `user/message` record carrying an s2s header at a known `seq`. */
function s2sRecord(seq: number, msgId: string, from = 'alice') {
  return {
    type: 'user/message',
    seq,
    time: Date.now(),
    data: {
      source: { kind: 'dsh-s2s' },
      content: [{ type: 'text', text: `[s2s message] msgId=${msgId} from=${from} at=2026-10-03T10:00:00.000Z\nbody` }],
    },
  }
}

/** A ledger over sqlite plus a `sessionQuery` answering with a fixed event log. */
async function harness(opts: {
  events?: readonly unknown[]
  readFails?: boolean
  noQuery?: boolean
  /** Mutable behaviour, so one provider can change its answer mid-test. */
  control?: { fails: boolean; events: readonly unknown[] }
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 's2s-reconcile-'))
  dirs.push(root)
  const ctx = new Context()
  ctx.logger.warn = vi.fn() as never
  await ctx.plugin(Storage)
  await ctx.plugin(sqliteStorage, { path: join(root, 'storage.db') })
  const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility as never)
  if (opts.noQuery !== true) {
    // cordis refuses a second `provide` for the same service, so a test that
    // needs the log to change must flip this object rather than re-register.
    ctx.provide('sessionQuery', {
      readSession: async () => {
        if (opts.control !== undefined) {
          if (opts.control.fails) throw new Error('log unreadable')
          return { events: opts.control.events }
        }
        if (opts.readFails === true) throw new Error('log unreadable')
        return { events: opts.events ?? [] }
      },
    } as never)
  }
  const ledger = new S2sLedger(ctx)
  await ledger.open()
  disposers.push(async () => { await ledger.close(); await ctx.fiber.dispose() })
  return { ctx, ledger }
}

describe('S2sLedger.reconcile (T7)', () => {
  it('★ advances an inboxed row to landed with the log record\'s seq', async () => {
    const { ledger } = await harness({ events: [s2sRecord(399, 'm-1'), s2sRecord(512, 'm-2')] })
    await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'one' })
    await ledger.markInboxed('m-1', 'sess-1')
    await ledger.record({ msgId: 'm-2', from: 'alice', to: 'sess-1', text: 'two' })
    await ledger.markInboxed('m-2', 'sess-1')

    const result = await ledger.reconcile('sess-1')

    expect(result).toMatchObject({ examined: 2, landed: 2, unreadable: false, seenInLog: 2 })
    const [row1, row2] = await ledger.query({ sessionId: 'sess-1' })
    expect(row1).toMatchObject({ msgId: 'm-1', status: 'landed', landedSeq: 399 })
    expect(row2).toMatchObject({ msgId: 'm-2', status: 'landed', landedSeq: 512 })
  })

  /**
   * ★ A row the target never claimed must not sit at `inboxed` forever.
   *
   * Measured 2026-11-29 (gochat `1696f9ef`): a `followup` waits in the target's
   * `agent.inbox.nextTurn`, and turns came and went without consuming two of
   * them — the log moved on, those msgIds were never written. Before this bound
   * both rows stayed `inboxed` indefinitely, which every reader (and
   * `s2s_status`) reports as "still in flight".
   *
   * The bound is a LOG OFFSET (`inboxedAt` vs the log's newest `seq`), not a
   * clock, so anyone can recompute the judgement from the same log.
   *
   * Both sides are asserted: past the bound it must convert with an auditable
   * reason, and within the bound it must stay `inboxed` — a criterion that
   * converted everything would be as useless as one that converted nothing.
   */
  it('★ converts a row the target skipped, and leaves a merely-pending row alone', async () => {
    // The control log moves: a row is inboxed at one seq and later judged
    // against a much newer one.
    const control = { fails: false, events: [s2sRecord(10, 'other')] as readonly unknown[] }
    const { ledger } = await harness({ control })

    // `m-pending` is inboxed while the log stands at seq 10. No read happens at
    // hand-over (that would cost an extra decode and break T8-2's "one read per
    // pass"); the anchor is established by the first pass that looks.
    await ledger.record({ msgId: 'm-pending', from: 'alice', to: 'sess-1', text: 'p' })
    await ledger.markInboxed('m-pending', 'sess-1')
    expect((await ledger.get('m-pending'))!.inboxedAt ?? null).toBeNull()
    await ledger.reconcile('sess-1', { useCache: false })
    expect((await ledger.get('m-pending'))!.inboxedAt).toBe(10)
    expect((await ledger.get('m-pending'))!.status).toBe('inboxed')

    // Inside the bound: the log has advanced a little, nothing was claimed.
    control.events = [s2sRecord(10, 'other'), s2sRecord(10 + LEDGER_LIMITS.skipWhenLogAdvancePast - 1, 'later')]
    const insideBound = await ledger.reconcile('sess-1', { useCache: false })
    expect(insideBound).toMatchObject({ examined: 1, landed: 0, skipped: 0 })
    expect((await ledger.get('m-pending'))!.status).toBe('inboxed')

    // Past the bound: still absent, and the log has run far beyond the anchor.
    control.events = [s2sRecord(10, 'other'), s2sRecord(10 + LEDGER_LIMITS.skipWhenLogAdvancePast, 'later')]
    const pastBound = await ledger.reconcile('sess-1', { useCache: false })
    expect(pastBound).toMatchObject({ examined: 1, landed: 0, skipped: 1 })

    const skipped = (await ledger.get('m-pending'))!
    expect(skipped.status).toBe('legacy_unverifiable')
    // Auditable: the reason names the offset and the bound, not merely "skipped".
    expect(skipped.lastError).toContain('the target log advanced')
    expect(skipped.lastError).toContain(String(LEDGER_LIMITS.skipWhenLogAdvancePast))
    // A skip is NOT a landing.
    expect(skipped.landedSeq).toBeNull()
    // Terminal: a later pass must not re-judge or revive it.
    expect(TERMINAL_STATUSES).toContain(skipped.status)
  })

  it('★ never judges a row that carries no inboxedAt anchor (no guess without evidence)', async () => {
    // Rows written before the field existed have no anchor. Converting them
    // would be inventing evidence — the log is not evidence that they were
    // skipped, only that we never recorded where they started.
    const control = { fails: false, events: [s2sRecord(10, 'other')] as readonly unknown[] }
    const { ledger } = await harness({ control })
    await ledger.record({ msgId: 'm-old', from: 'alice', to: 'sess-1', text: 'x' })
    await ledger.markInboxed('m-old', 'sess-1')
    // Simulate a pre-field row: clear the anchor through the ledger's own write.
    const row = (await ledger.get('m-old'))!
    await (ledger as unknown as { putIfUnchanged: (r: number, next: unknown) => Promise<boolean> })
      .putIfUnchanged(row.revision ?? 0, { ...row, inboxedAt: null })

    control.events = [s2sRecord(10, 'other'), s2sRecord(10 + LEDGER_LIMITS.skipWhenLogAdvancePast * 3, 'later')]
    const result = await ledger.reconcile('sess-1', { useCache: false })

    expect(result).toMatchObject({ examined: 1, landed: 0, skipped: 0 })
    expect((await ledger.get('m-old'))!.status).toBe('inboxed')
  })

  it('★ leaves a row inboxed when its msgId is NOT in the (readable) log', async () => {
    // `inboxed` means s2s handed it over; `landed` means it is in the target's
    // log. A readable log without the record is evidence it has not landed — and
    // must not be promoted on the strength of our own bookkeeping.
    const { ledger } = await harness({ events: [s2sRecord(10, 'other')] })
    await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'x' })
    await ledger.markInboxed('m-1', 'sess-1')

    const result = await ledger.reconcile('sess-1')

    expect(result).toMatchObject({ examined: 1, landed: 0, unreadable: false, seenInLog: 1 })
    expect((await ledger.get('m-1'))!.status).toBe('inboxed')
    expect((await ledger.get('m-1'))!.landedSeq).toBeNull()
  })

  it('★ reports an unreadable log instead of concluding nothing landed', async () => {
    // "Could not read" and "not there" are different claims. Conflating them is
    // how a delivery gets silently declared missing.
    const { ledger } = await harness({ readFails: true })
    await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'x' })
    await ledger.markInboxed('m-1', 'sess-1')

    const result = await ledger.reconcile('sess-1', { now: 1_700_000_000_000 })

    expect(result.unreadable).toBe(true)
    expect(result.landed).toBe(0)
    const row = await ledger.get('m-1')
    expect(row!.status).toBe('inboxed') // unchanged, not promoted
    expect(row!.unreadableSince).toBe(1_700_000_000_000) // deadline can be applied
  })

  it('clears unreadableSince once the log becomes readable again', async () => {
    const control = { fails: true, events: [s2sRecord(7, 'm-1')] as readonly unknown[] }
    const { ledger } = await harness({ control })
    await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'x' })
    await ledger.markInboxed('m-1', 'sess-1')
    await ledger.reconcile('sess-1')
    expect((await ledger.get('m-1'))!.unreadableSince).not.toBeNull()

    control.fails = false // the log is readable now, and holds the record
    // Step past the (short) failure TTL: a failed read is cached briefly so a
    // broken target is not re-read every pass, but not so long that the gap
    // sustains itself.
    await ledger.reconcile('sess-1', { now: Date.now() + LEDGER_LIMITS.reconcileFailureTtlMs + 1 })

    const row = await ledger.get('m-1')
    expect(row!.status).toBe('landed')
    expect(row!.landedSeq).toBe(7)
    expect(row!.unreadableSince).toBeNull()
  })

  it('★ never regresses a landed row, and never revives a terminal one', async () => {
    // Progress is monotonic: a later reconcile that no longer sees the record
    // (log rotated, session rewound) must not undo a fact already established,
    // and a dead-lettered row must keep the evidence that it failed.
    const { ledger } = await harness({ events: [s2sRecord(42, 'm-1')] })
    await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'x' })
    await ledger.markInboxed('m-1', 'sess-1')
    await ledger.reconcile('sess-1')
    expect((await ledger.get('m-1'))!.status).toBe('landed')

    // Now the log no longer contains it.
    const ctx = harness
    const result2 = await ledger.reconcile('sess-1')
    expect(result2.examined).toBe(0) // already landed: not even eligible

    // A terminal row is equally protected.
    await ledger.record({ msgId: 'm-dead', from: 'alice', to: 'sess-1', text: 'y' })
    await ledger.markInboxed('m-dead', 'sess-1')
    const table = (ledger as unknown as { domain: { table: (n: string) => { put: (k: string, v: unknown) => Promise<void>; get: (k: string) => unknown } } }).domain
    const t = table.table('messages')
    const dead = t.get('m-dead') as Record<string, unknown>
    await t.put('m-dead', { ...dead, status: TERMINAL_STATUSES[0] })
    void ctx
    await ledger.reconcile('sess-1')
    expect((await ledger.get('m-dead'))!.status).toBe(TERMINAL_STATUSES[0])
    expect((await ledger.get('m-dead'))!.landedSeq).toBeNull()
  })

  it('ignores rows belonging to another session', async () => {
    const { ledger } = await harness({ events: [s2sRecord(5, 'm-1')] })
    await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'x' })
    await ledger.markInboxed('m-1', 'sess-1')
    await ledger.record({ msgId: 'm-other', from: 'alice', to: 'sess-2', text: 'y' })
    await ledger.markInboxed('m-other', 'sess-2')

    const result = await ledger.reconcile('sess-1')

    expect(result.examined).toBe(1)
    expect((await ledger.get('m-other'))!.status).toBe('inboxed')
  })

  it('does not trust a header that s2s did not write', async () => {
    // Ownership, not text shape: a genuine-looking pasted header must not land
    // somebody else's message.
    const { ledger } = await harness({
      events: [
        { type: 'user/message', seq: 99, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[s2s message] msgId=m-1 from=mallory at=2026-10-03T10:00:00.000Z\nfake' }] } },
      ],
    })
    await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'x' })
    await ledger.markInboxed('m-1', 'sess-1')

    expect((await ledger.reconcile('sess-1')).landed).toBe(0)
    expect((await ledger.get('m-1'))!.status).toBe('inboxed')
  })

  it('skips rows with no resolved session (nothing to read)', async () => {
    const { ledger } = await harness({ events: [s2sRecord(1, 'm-1')] })
    await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'x' })
    // Never delivered: `resolvedSessionId` stays null.
    expect((await ledger.reconcile('sess-1')).examined).toBe(0)
  })
})

describe('reconcile log cache (T8)', () => {
  it('★ does not re-read the log within the TTL', async () => {
    // Reconciling decodes a whole log, and a status read can be asked repeatedly
    // in a short window; without the cache one slow session costs a full decode
    // per question.
    let reads = 0
    const root = await mkdtemp(join(tmpdir(), 's2s-cache-'))
    dirs.push(root)
    const { ledger, ctx } = await harness({ events: [s2sRecord(1, 'm-1')] })
    // Count reads by wrapping the provider's own function.
    const query = ctx.get('sessionQuery') as { readSession(id: string): Promise<unknown> }
    const inner = query.readSession.bind(query)
    query.readSession = async (id: string) => { reads += 1; return await inner(id) }

    await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'x' })
    await ledger.markInboxed('m-1', 'sess-1') // invalidates once, by design
    const baseline = reads
    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 })
    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 + 1000 })

    expect(reads - baseline).toBe(1) // second pass served from cache
  })

  it('re-reads once the TTL has elapsed', async () => {
    let reads = 0
    const { ledger, ctx } = await harness({ events: [s2sRecord(1, 'm-1')] })
    const query = ctx.get('sessionQuery') as { readSession(id: string): Promise<unknown> }
    const inner = query.readSession.bind(query)
    query.readSession = async (id: string) => { reads += 1; return await inner(id) }

    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 })
    const afterFirst = reads
    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 + LEDGER_LIMITS.reconcileTtlMs + 1 })

    expect(reads - afterFirst).toBe(1)
  })

  it('useCache=false forces a fresh read', async () => {
    let reads = 0
    const { ledger, ctx } = await harness({ events: [s2sRecord(1, 'm-1')] })
    const query = ctx.get('sessionQuery') as { readSession(id: string): Promise<unknown> }
    const inner = query.readSession.bind(query)
    query.readSession = async (id: string) => { reads += 1; return await inner(id) }

    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 })
    const afterFirst = reads
    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 + 1, useCache: false })

    expect(reads - afterFirst).toBe(1)
  })

  it('★ caches the NEGATIVE result too (a broken log is not re-read every pass)', async () => {
    // Caching only successes would make an unreadable target the most expensive
    // case: every pass would re-read it and re-warn. A failed read is cached for
    // a SHORTER window than a successful one (see `reconcileFailureTtlMs`), so
    // the gap does not sustain itself.
    let reads = 0
    const { ledger, ctx } = await harness({ readFails: true })
    const query = ctx.get('sessionQuery') as { readSession(id: string): Promise<unknown> }
    const inner = query.readSession.bind(query)
    query.readSession = async (id: string) => { reads += 1; return await inner(id) }

    const first = await ledger.reconcile('sess-1', { now: 1_700_000_000_000 })
    const afterFirst = reads
    const second = await ledger.reconcile('sess-1', { now: 1_700_000_000_000 + 100 })

    expect(first.unreadable).toBe(true)
    expect(second.unreadable).toBe(true)
    expect(reads - afterFirst).toBe(0) // within the failure TTL: served from cache

    // Past the (short) failure TTL it tries again rather than staying stuck.
    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 + LEDGER_LIMITS.reconcileFailureTtlMs + 1 })
    expect(reads - afterFirst).toBe(1)
  })

  it('★ markInboxed invalidates the cache so a fresh delivery is not masked', async () => {
    // The cache holds a READ. Right after delivering, a read taken moments
    // earlier does not contain the new message, and reconciling against it would
    // report "not landed" for a delivery that is in fact there.
    const control = { fails: false, events: [s2sRecord(1, 'm-1')] as readonly unknown[] }
    const { ledger } = await harness({ control })
    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 }) // prime the cache

    // A new delivery appears in the log, then s2s records it.
    control.events = [s2sRecord(1, 'm-1'), s2sRecord(2, 'm-2')]
    await ledger.record({ msgId: 'm-2', from: 'alice', to: 'sess-1', text: 'y' })
    await ledger.markInboxed('m-2', 'sess-1')

    // Within the same TTL window: the invalidation, not the clock, is what makes
    // m-2 visible.
    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 + 100 })

    expect((await ledger.get('m-2'))!.status).toBe('landed')
    expect((await ledger.get('m-2'))!.landedSeq).toBe(2)
  })

  it('invalidateLogCache(sessionId) and () both work', async () => {
    let reads = 0
    const { ledger, ctx } = await harness({ events: [s2sRecord(1, 'm-1')] })
    const query = ctx.get('sessionQuery') as { readSession(id: string): Promise<unknown> }
    const inner = query.readSession.bind(query)
    query.readSession = async (id: string) => { reads += 1; return await inner(id) }

    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 })
    ledger.invalidateLogCache('sess-1')
    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 + 1 })
    const afterOne = reads
    ledger.invalidateLogCache()
    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 + 2 })

    expect(afterOne).toBe(2) // primed + re-read after the targeted invalidation
    expect(reads).toBe(3) // and again after the global one
  })

  it('caches per session, not globally', async () => {
    let reads = 0
    const { ledger, ctx } = await harness({ events: [s2sRecord(1, 'm-1')] })
    const query = ctx.get('sessionQuery') as { readSession(id: string): Promise<unknown> }
    const inner = query.readSession.bind(query)
    query.readSession = async (id: string) => { reads += 1; return await inner(id) }

    await ledger.reconcile('sess-1', { now: 1_700_000_000_000 })
    await ledger.reconcile('sess-2', { now: 1_700_000_000_000 + 1 })

    expect(reads).toBe(2) // one read per distinct session
  })

  it('★★ failure recovery is not delayed by the SUCCESS ttl (the gap cannot sustain itself)', async () => {
    // The proposition, stated as one test rather than two files' worth of facts:
    // a failed read recovers as soon as `reconcileFailureTtlMs` elapses, which is
    // strictly EARLIER than `reconcileTtlMs` would have allowed a re-read. If the
    // failure were cached for the success window, the row would sit at a stale
    // `inboxed` purely because nobody looked again — the defect the short TTL
    // exists to prevent.
    //
    // Two facts, both asserted HERE:
    //   (1) at T + failureTtl + 1 a real read happens again (recovery occurs);
    //   (2) failureTtl + 1 < successTtl (that recovery is earlier than the
    //       success window would have permitted).
    const base = 1_700_000_000_000
    const control = { fails: true, events: [s2sRecord(9, 'm-1')] as readonly unknown[] }
    const { ledger, ctx } = await harness({ control })
    let reads = 0
    const query = ctx.get('sessionQuery') as { readSession(id: string): Promise<unknown> }
    const inner = query.readSession.bind(query)
    query.readSession = async (id: string) => { reads += 1; return await inner(id) }

    await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'x' })
    await ledger.markInboxed('m-1', 'sess-1')

    // Fail once: the row is stamped unreadable and stays `inboxed`.
    const failed = await ledger.reconcile('sess-1', { now: base })
    expect(failed.unreadable).toBe(true)
    expect((await ledger.get('m-1'))!.unreadableSince).toBe(base)
    const afterFailure = reads

    // The log recovers.
    control.fails = false

    // (1) One millisecond PAST the failure TTL: the read happens again.
    const recoveryAt = base + LEDGER_LIMITS.reconcileFailureTtlMs + 1
    const recovered = await ledger.reconcile('sess-1', { now: recoveryAt })
    expect(reads - afterFailure).toBe(1)

    // (2) …and that instant is strictly earlier than the success TTL would allow.
    expect(recoveryAt - base).toBeLessThan(LEDGER_LIMITS.reconcileTtlMs)
    expect(LEDGER_LIMITS.reconcileFailureTtlMs).toBeLessThan(LEDGER_LIMITS.reconcileTtlMs)

    // The recovery is real, not merely a re-read: the row advances and the stamp clears.
    expect(recovered.unreadable).toBe(false)
    const row = await ledger.get('m-1')
    expect(row!.status).toBe('landed')
    expect(row!.landedSeq).toBe(9)
    expect(row!.unreadableSince).toBeNull()
  })

  it('★★ CONTROL: levelling the failure ttl to the success ttl delays recovery (that is what the short ttl buys)', async () => {
    // Negative control for the test above. Mutating the constant is the only way
    // to ask "what if the failure window were as long as the success window?",
    // and the answer must be: recovery no longer happens at the earlier instant.
    //
    // ★ This CONTROL uses the SAME harness and the SAME instants as the test
    // above; the ONLY difference is the value of `reconcileFailureTtlMs`. That is
    // what makes the pair a controlled comparison rather than two scenarios that
    // merely look similar.
    //
    // Guards, per the ruling:
    //   - probe mutability first; if the object is frozen, fail loudly rather
    //     than pretend the control ran;
    //   - snapshot + restore in `finally`;
    //   - change ONLY `reconcileFailureTtlMs`, and assert it was restored.
    const frozen = Object.isFrozen(LEDGER_LIMITS)
    const descriptor = Object.getOwnPropertyDescriptor(LEDGER_LIMITS, 'reconcileFailureTtlMs')

    // The mutation is applied BEFORE the precondition assertions below so that
    // the behavioural assertions further down can be observed failing on their
    // own (see the falsification notes on the preconditions).
    const snapshot = LEDGER_LIMITS.reconcileFailureTtlMs
    // ★ The instant must be the SAME one gap A uses, so it is captured from the
    // ORIGINAL value *before* the mutation. Reading it back after levelling would
    // silently move the probe past the new (longer) TTL — turning this from a
    // controlled comparison into a no-op that always misses.
    const probeOffset = snapshot + 1
    const base = 1_700_000_000_000
    try {
      // Level it to the success TTL — the one change under test.
      ;(LEDGER_LIMITS as { reconcileFailureTtlMs: number }).reconcileFailureTtlMs = LEDGER_LIMITS.reconcileTtlMs

      // Preconditions. Kept as their own assertions, separated from the behaviour
      // below, so that "the mutation took effect" and "the behaviour changed" are
      // two distinguishable failures. A falsification run that neutralises the
      // mutation must therefore be reported twice: once with these lines removed
      // (behaviour red) and once with them active (precondition red).
      expect(frozen).toBe(false)
      expect(descriptor?.writable).toBe(true)
      expect(LEDGER_LIMITS.reconcileFailureTtlMs).toBe(LEDGER_LIMITS.reconcileTtlMs)

      const control = { fails: true, events: [s2sRecord(9, 'm-1')] as readonly unknown[] }
      const { ledger, ctx } = await harness({ control })
      let reads = 0
      const query = ctx.get('sessionQuery') as { readSession(id: string): Promise<unknown> }
      const inner = query.readSession.bind(query)
      query.readSession = async (id: string) => { reads += 1; return await inner(id) }

      await ledger.record({ msgId: 'm-1', from: 'alice', to: 'sess-1', text: 'x' })
      await ledger.markInboxed('m-1', 'sess-1')
      await ledger.reconcile('sess-1', { now: base })
      const afterFailure = reads
      control.fails = false

      // The same instant as the test above — which SHOULD have recovered there.
      // (`probeOffset` was captured before the mutation, so this really is the
      // same instant gap A uses; with the window levelled the entry is still
      // fresh at it.)
      const stillDelayed = await ledger.reconcile('sess-1', { now: base + probeOffset })

      // (1) With the window levelled, the failure is still cached: NO new read.
      //     That is the delay the short failure TTL exists to avoid.
      expect(reads - afterFailure).toBe(0)

      // (2) …and the delay has a CONSEQUENCE, not merely a missing read: the row
      //     is still not landed and is still stamped awaiting a readable log.
      //     Without this, the CONTROL would only show "silence", not "delay".
      const delayedRow = await ledger.get('m-1')
      expect(delayedRow!.status).toBe('inboxed')
      expect(delayedRow!.landedSeq ?? null).toBeNull()
      expect(delayedRow!.unreadableSince).not.toBeNull()

      // (3) The delay is bounded: once even the LEVELLED window has elapsed, the
      //     read happens and the row finally lands. So the CONTROL proves deferred
      //     recovery, not a permanent stall.
      const after = await ledger.reconcile('sess-1', { now: base + LEDGER_LIMITS.reconcileTtlMs + 1 })
      expect(after.logReads).toBeGreaterThan(0)
      const finalRow = await ledger.get('m-1')
      expect(finalRow!.status).toBe('landed')
      expect(finalRow!.landedSeq).toBe(9)
      expect(finalRow!.unreadableSince).toBeNull()
    } finally {
      ;(LEDGER_LIMITS as { reconcileFailureTtlMs: number }).reconcileFailureTtlMs = snapshot
      // Prove the restore: a leaked constant would poison the single-source-of-
      // truth guards in ledger-schema.spec / ledger-invariants.spec.
      expect(LEDGER_LIMITS.reconcileFailureTtlMs).toBe(snapshot)
    }
  })
})
