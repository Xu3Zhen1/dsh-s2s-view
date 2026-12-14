import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Storage } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import * as sqliteStorage from '@deepseek-ai/dsh-storage-sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { S2sLedger } from '../src/ledger.ts'
import { S2sExpectationsService } from '../src/expectations-timer.ts'
import {
  EXPECTATION_DEADLINE_MS,
  deadlineFor,
  notificationIdFor,
  overdueDecision,
  notificationText,
  type ExpectationRecord,
} from '../src/expectations.ts'

/**
 * C3 acceptance (plan §3.7 / §3.7.1). Three properties are under test:
 *
 *   1. a deadline that passes becomes `overdue` **without a status read**;
 *   2. exactly one notification task is persisted per request, and it is written
 *      before the send so a crash can repeat but never lose it;
 *   3. the exclusions hold — not landed, cancelled, or an explicitly landed reply
 *      must not produce an overdue row.
 *
 * The service is driven with a pinned clock (`tick(now)`), so the timer itself is
 * not what these cases prove; the live check covers "it fires on its own".
 */

const T0 = 1_000_000
const DEADLINE = EXPECTATION_DEADLINE_MS

const disposers: Array<() => Promise<void>> = []
const dirs: string[] = []

afterEach(async () => {
  for (const dispose of disposers.splice(0)) {
    try { await dispose() } catch { /* cleanup must not mask the real result */ }
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** A session-log event carrying one s2s delivery, in the shape the parser reads. */
function logEvent(msgId: string, seq: number, at: number) {
  return {
    type: 'user/message',
    seq,
    time: at,
    data: {
      source: { kind: 'dsh-s2s' },
      content: [{ type: 'text', text: '[s2s message] msgId=' + msgId + ' from=session-a at=' + new Date(at).toISOString() + '\nbody' }],
    },
  }
}

async function openLedger(name: string) {
  const root = await mkdtemp(join(tmpdir(), `s2s-c3-${name}-`))
  dirs.push(root)
  const ctx = new Context()
  ctx.logger.warn = vi.fn() as never
  await ctx.plugin(Storage)
  await ctx.plugin(sqliteStorage, { path: join(root, 'storage.db') })
  const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility as never)
  const ledger = new S2sLedger(ctx, { timerIntervalMs: 0 })
  await ledger.open()
  disposers.push(async () => { await ledger.close(); await ctx.fiber.dispose() })
  return { ctx, ledger }
}

/** Seed an expectation plus a request row, optionally landed in the target's log. */
async function seed(
  ctx: Context,
  ledger: S2sLedger,
  options: { landed?: boolean; cancelled?: boolean; replyLanded?: boolean; explicitLink?: boolean } = {},
) {
  const landed = options.landed !== false
  const landedAt = T0
  await ledger.recordExpectation({ requestId: 'req-1', msgId: 'm-req', fromSessionId: 'session-a', toSessionId: 'session-b', createdAt: T0 - 5000 })
  await ledger.record({ msgId: 'm-req', from: 'session-a', to: 'session-b', text: 'request' })
  await ledger.markInboxed('m-req', 'session-b')
  const events = [] as ReturnType<typeof logEvent>[]
  if (landed) events.push(logEvent('m-req', 7, landedAt))
  if (options.replyLanded === true) {
    await ledger.record({ msgId: 'm-reply', from: 'session-b', to: 'session-a', text: 'reply' })
    await ledger.markInboxed('m-reply', 'session-a')
    events.push(logEvent('m-reply', 9, landedAt + 1000))
  }
  ctx.provide('sessionQuery', {
    readSession: async function(sessionId: string) {
      // The requester's log carries the reply; the peer's carries the request.
      const mine = sessionId === 'session-a' ? events.filter(function(e) { return e.data.content[0]!.text.includes('m-reply') }) : events
      return { events: mine }
    },
  } as never)
  await ledger.reconcile('session-b', { now: landedAt + 200, useCache: false })
  if (options.replyLanded === true) await ledger.reconcile('session-a', { now: landedAt + 200, useCache: false })
  if (options.cancelled === true) await ledger.cancelExpectation('req-1', T0 + 10)
  if (options.explicitLink === true) await ledger.linkExpectation('req-1', { replyMsgId: 'm-reply', source: 'explicit', at: T0 + 300 })
  return landedAt
}

/**
 * A fresh context plus a fresh service instance that shares **only the durable
 * store**. cordis services are named, so a second instance cannot live on the
 * same context; a new context is the honest model of the post-restart world:
 * no timer memory, same tables.
 */
function restartWith(ledger: S2sLedger, broker?: unknown) {
  const ctx = new Context()
  ctx.logger.warn = vi.fn() as never
  ctx.provide('s2sLedger', ledger as never)
  if (broker !== undefined) ctx.provide('s2sBroker', broker as never)
  const service = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
  return { ctx, service }
}

function expectation(overrides: Partial<ExpectationRecord> = {}): ExpectationRecord {
  return {
    requestId: 'req-1',
    msgId: 'm-req',
    fromSessionId: 'session-a',
    toSessionId: 'session-b',
    createdAt: T0,
    requestLandedAt: T0,
    deadlineAt: null,
    notificationId: null,
    notifiedAt: null,
    notifyAttempts: 0,
    overdueAt: null,
    inferredReplyMsgId: null,
    explicitReplyMsgId: null,
    replyLandedAt: null,
    cancelledAt: null,
    linkHistory: [],
    revision: 0,
    ...overrides,
  }
}

describe('overdue decision (pure)', () => {
  const base = { now: T0 + DEADLINE + 1, deadlineMs: DEADLINE, requestLanded: true, explicitReplyLanded: undefined }

  it('is due one millisecond after the deadline', () => {
    expect(overdueDecision(expectation(), base).due).toBe(true)
    expect(overdueDecision(expectation(), { ...base, now: T0 + DEADLINE - 1 }).due).toBe(false)
  })

  it('never judges a request whose landing was never observed', () => {
    // The clock starts at landing; blaming the peer for an unconfirmed delivery
    // would be a judgement about something we did not see (§4 ruling 6).
    const decision = overdueDecision(expectation({ requestLandedAt: null }), { ...base, requestLanded: false })
    expect(decision.due).toBe(false)
    expect(decision.reason).toMatch(/request-not-landed/)
  })

  it('does not fire when an explicit reply already landed', () => {
    const decision = overdueDecision(expectation({ explicitReplyMsgId: 'm-reply' }), { ...base, explicitReplyLanded: true })
    expect(decision.due).toBe(false)
    expect(decision.reason).toMatch(/wait closed/)
  })

  it('still fires when the explicit reply did not land or could not be read', () => {
    // "linked but not landed" and "cannot read" are both NOT closed: an overdue
    // row here is the honest reading, and the notice says what is missing.
    expect(overdueDecision(expectation({ explicitReplyMsgId: 'm-reply' }), { ...base, explicitReplyLanded: false }).due).toBe(true)
    expect(overdueDecision(expectation({ explicitReplyMsgId: 'm-reply' }), base).due).toBe(true)
  })

  it('ignores an inferred candidate — it does not stop the timeout (§3.3.2)', () => {
    expect(overdueDecision(expectation({ inferredReplyMsgId: 'm-maybe' }), { ...base, explicitReplyLanded: true }).due).toBe(true)
  })

  it('is not due twice, and not due after cancellation', () => {
    expect(overdueDecision(expectation({ overdueAt: T0 + DEADLINE }), base).reason).toMatch(/already-overdue/)
    expect(overdueDecision(expectation({ cancelledAt: T0 }), base).reason).toMatch(/cancelled/)
  })

  it('derives the deadline from the landing time, not from creation', () => {
    expect(deadlineFor(expectation({ requestLandedAt: T0 + 60_000 }), DEADLINE)).toBe(T0 + 60_000 + DEADLINE)
    // A materialized deadline wins, so a re-read cannot move it.
    expect(deadlineFor(expectation({ deadlineAt: T0 + 1 }), DEADLINE)).toBe(T0 + 1)
  })

  it('derives one stable notification id per request', () => {
    expect(notificationIdFor('req-1')).toBe(notificationIdFor('req-1'))
    expect(notificationIdFor('req-1')).not.toBe(notificationIdFor('req-2'))
  })

  it('states the no-action rule and the late-closure rule in the notice', () => {
    const text = notificationText(expectation(), T0 + DEADLINE)
    expect(text).toContain('OVERDUE')
    expect(text).toContain('needs no action')
    expect(text).toContain('replied(late)')
    // Never claims exactly-once or that the message was consumed.
    expect(text.toLowerCase()).not.toContain('consumed')
  })
})

describe('overdue sweep and notification task (real ledger)', () => {
  it('marks overdue and persists exactly one task, without any status read', async () => {
    const { ctx, ledger } = await openLedger('sweep')
    const landedAt = await seed(ctx, ledger)
    const service = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })

    const result = await service.tick(landedAt + DEADLINE + 1)
    expect(result.ran).toBe(true)
    expect(result.markedOverdue).toBe(1)
    expect(result.enqueued).toBe(1)

    const record = await ledger.getExpectation('req-1')
    expect(record?.overdueAt).toBe(landedAt + DEADLINE)
    expect(record?.notificationId).toBe(notificationIdFor('req-1'))

    const tasks = await ledger.queryNotifications({ requestId: 'req-1' })
    expect(tasks).toHaveLength(1)
    // The task is attempted in the SAME tick it was created — a deadline should
    // not wait an extra interval to notify. With no channel mounted the attempt
    // fails, so it stays pending with the reason recorded (asserted in full by
    // the retry case below).
    expect(tasks[0]!.state).toBe('pending')
    expect(tasks[0]!.attempts).toBe(1)
    expect(result.failed).toBe(1)
  })

  it('does not fire before the deadline, and reports the row as skipped', async () => {
    const { ctx, ledger } = await openLedger('early')
    const landedAt = await seed(ctx, ledger)
    const service = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
    const result = await service.tick(landedAt + DEADLINE - 1)
    expect(result.markedOverdue).toBe(0)
    expect(result.skipped).toBe(1)
    expect(await ledger.queryNotifications()).toHaveLength(0)
  })

  it('a second pass changes nothing (idempotent, no second task)', async () => {
    const { ctx, ledger } = await openLedger('twice')
    const landedAt = await seed(ctx, ledger)
    const service = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
    await service.tick(landedAt + DEADLINE + 1)
    const second = await service.tick(landedAt + DEADLINE + 2)
    expect(second.markedOverdue).toBe(0)
    expect(second.enqueued).toBe(0)
    expect(second.alreadyOverdue).toBe(1)
    expect(await ledger.queryNotifications()).toHaveLength(1)
  })

  it('delivers through the broker and marks the task delivered', async () => {
    const { ctx, ledger } = await openLedger('deliver')
    const landedAt = await seed(ctx, ledger)
    const sent: Array<{ sessionId: string; text: string }> = []
    ctx.provide('s2sBroker', {
      deliver: function(sessionId: string, input: { text: string }) {
        sent.push({ sessionId, text: input.text })
        return { state: 'idle' }
      },
    } as never)
    const service = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
    const result = await service.tick(landedAt + DEADLINE + 1)

    expect(result.delivered).toBe(1)
    expect(result.failed).toBe(0)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.sessionId).toBe('session-a')
    expect(sent[0]!.text).toContain('req-1')

    const tasks = await ledger.queryNotifications({ requestId: 'req-1' })
    expect(tasks[0]!.state).toBe('delivered')
    expect(tasks[0]!.attempts).toBe(1)
    expect(tasks[0]!.deliveredAt).toBeTypeOf('number')
    const record = await ledger.getExpectation('req-1')
    expect(record?.notifiedAt).toBeTypeOf('number')
  })

  it('keeps the task pending on a failed send, then repeats the attempt (declared window)', async () => {
    const { ctx, ledger } = await openLedger('retry')
    const landedAt = await seed(ctx, ledger)
    // First tick: no channel at all — the task must survive as pending, with the
    // reason recorded, rather than disappear.
    const service = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
    const first = await service.tick(landedAt + DEADLINE + 1)
    expect(first.failed).toBe(1)
    let task = (await ledger.queryNotifications({ requestId: 'req-1' }))[0]!
    expect(task.state).toBe('pending')
    expect(task.attempts).toBe(1)
    expect(task.lastError).toContain('no delivery channel')

    // Second tick with a working channel: the attempt count rises, which is the
    // observable trace of an at-least-once repeat window (§3.7.1).
    ctx.provide('s2sBroker', { deliver: function() { return { state: 'idle' } } } as never)
    const second = await service.tick(landedAt + DEADLINE + 2)
    expect(second.delivered).toBe(1)
    task = (await ledger.queryNotifications({ requestId: 'req-1' }))[0]!
    expect(task.state).toBe('delivered')
    expect(task.attempts).toBe(2)
  })

  it('a delivered task is never re-sent by a later pass', async () => {
    const { ctx, ledger } = await openLedger('no-resend')
    const landedAt = await seed(ctx, ledger)
    let sends = 0
    ctx.provide('s2sBroker', { deliver: function() { sends += 1; return { state: 'idle' } } } as never)
    const service = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
    await service.tick(landedAt + DEADLINE + 1)
    const later = await service.tick(landedAt + DEADLINE + 60_000)
    expect(later.delivered).toBe(0)
    expect(sends).toBe(1)
  })

  it('does not fire for a cancelled request', async () => {
    const { ctx, ledger } = await openLedger('cancelled')
    const landedAt = await seed(ctx, ledger, { cancelled: true })
    const service = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
    const result = await service.tick(landedAt + DEADLINE + 1)
    expect(result.markedOverdue).toBe(0)
    expect(await ledger.queryNotifications()).toHaveLength(0)
  })

  it('does not fire when an explicit reply has landed', async () => {
    const { ctx, ledger } = await openLedger('answered')
    const landedAt = await seed(ctx, ledger, { replyLanded: true, explicitLink: true })
    const service = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
    const result = await service.tick(landedAt + DEADLINE + 1)
    expect(result.markedOverdue).toBe(0)
    expect(await ledger.queryNotifications()).toHaveLength(0)
  })

  it('reports ledger-not-open instead of silence when the store is closed', async () => {
    const { ctx } = await openLedger('closed')
    const service = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
    await ctx.fiber.dispose()
    const result = await service.tick(T0)
    expect(result.ran).toBe(false)
    expect(result.reason).toMatch(/ledger-not-open/)
  })

  it('a fresh instance (restart) does not re-send a delivered notice', async () => {
    // Models a restart at the level this code owns: a NEW context and service
    // instance (no in-memory timer state) reading the SAME durable task table.
    // The notice must not be sent twice, which is what "正常重启不重发" means.
    const { ctx, ledger } = await openLedger('restart')
    const landedAt = await seed(ctx, ledger)
    let sends = 0
    ctx.provide('s2sBroker', { deliver: function() { sends += 1; return { state: 'idle' } } } as never)
    const first = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
    await first.tick(landedAt + DEADLINE + 1)
    expect(sends).toBe(1)

    const { ctx: ctx2, service: restarted } = restartWith(ledger)
    expect(restarted.status().ticks).toBe(0)
    const after = await restarted.tick(landedAt + DEADLINE + 60_000)
    expect(after.delivered).toBe(0)
    expect(sends).toBe(1)
    expect(after.alreadyOverdue).toBe(1)
    await ctx2.fiber.dispose()
  })

  it('a crash between the send and the mark repeats once, and is never silently dropped', async () => {
    // The declared duplicate window (§3.7.1), made deterministic: the hand-over
    // happens, then the process "dies" before the delivered marker. On recovery the
    // task is still pending, so it is sent again — one extra notice, zero losses.
    const { ctx, ledger } = await openLedger('crash-window')
    const landedAt = await seed(ctx, ledger)
    const sent: string[] = []
    let calls = 0
    ctx.provide('s2sBroker', {
      deliver: function(_sessionId: string, input: { msgId: string }) {
        calls += 1
        sent.push(input.msgId)
        // First attempt: the hand-over succeeded and then the process died.
        if (calls === 1) throw new Error('simulated crash after the hand-over, before the mark')
        return { state: 'idle' }
      },
    } as never)

    const dying = new S2sExpectationsService(ctx, { timerIntervalMs: 0 })
    const firstPass = await dying.tick(landedAt + DEADLINE + 1)
    expect(sent).toHaveLength(1)
    expect(firstPass.failed).toBe(1)
    let task = (await ledger.queryNotifications({ requestId: 'req-1' }))[0]!
    expect(task.state).toBe('pending')
    expect(task.attempts).toBe(1)

    // Recovery: a new instance with a working broker re-reads the pending task.
    const { ctx: ctx2, service: recovered } = restartWith(ledger, {
      deliver: function(_sessionId: string, input: { msgId: string }) { sent.push(input.msgId); return { state: 'idle' } },
    })
    const secondPass = await recovered.tick(landedAt + DEADLINE + 2)
    await ctx2.fiber.dispose()
    expect(secondPass.delivered).toBe(1)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toBe(sent[1])
    task = (await ledger.queryNotifications({ requestId: 'req-1' }))[0]!
    expect(task.state).toBe('delivered')
    expect(task.attempts).toBe(2)
    // Exactly one task row: the repeat came from re-sending, never from a second task.
    expect(await ledger.queryNotifications({ requestId: 'req-1' })).toHaveLength(1)
  })
})