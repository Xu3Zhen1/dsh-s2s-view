/**
 * Wiring proof for the quiet watch: the rules are tested purely elsewhere
 * (tests/quiet-watch.spec.ts); this file proves the sweep actually reaches them,
 * and that it stays silent when nothing asks for it.
 *
 * Three readings, deliberately — a "never fires" implementation must fail here:
 *   - enabled + silent target + no reply  ⇒ exactly one `quiet:` notice;
 *   - enabled + replied                   ⇒ no notice (撤销观察);
 *   - disabled (the shipped default)      ⇒ no notice at all, because a new
 *     notification kind must not appear on a host that did not enable it.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import * as sqliteStorage from '@deepseek-ai/dsh-storage-sqlite'
import { S2sLedger } from '../src/ledger.ts'
import { S2sExpectationsService } from '../src/expectations-timer.ts'

const NOW = 2_000_000_000
const QUIET = 120_000
const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

async function harness(quietWindowMs?: number) {
  const root = await mkdtemp(join(tmpdir(), 's2s-quiet-'))
  dirs.push(root)
  const ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(sqliteStorage, { path: ':memory:' })
  const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility as never)
  const ledger = new S2sLedger(ctx)
  await ledger.open()
  // The target stopped ten quiet windows ago and never replied.
  ctx.provide('sessionQuery', { readSession: async () => ({ events: [{ at: NOW - 10 * QUIET, type: 'turn/end' }] }) } as never)
  await ledger.record({ msgId: 'm-1', from: 'session-a', to: 'session-b', text: 'please answer' })
  await ledger.recordExpectation({ requestId: 'req-1', msgId: 'm-1', fromSessionId: 'session-a', toSessionId: 'session-b', createdAt: NOW - 20 * QUIET })
  // Land it through the ledger's own landing path so the watch clock exists. Typed
  // cast on purpose: this is an internal seam, and the alternative would be to
  // weaken the "clock starts at landing" rule just to make a test constructible.
  await (ledger as unknown as { applyRequestLanded(msgId: string, at: number, deadlineMs: number): Promise<void> })
    .applyRequestLanded('m-1', NOW - 20 * QUIET, 600_000)
  return { ctx, ledger, service: new S2sExpectationsService(ctx, { timerIntervalMs: 0, ...(quietWindowMs === undefined ? {} : { quietWindowMs }) }) }
}

describe('quiet watch wiring', () => {
  it('queues exactly one quiet notice when enabled, silent, and unanswered', async () => {
    const { ledger, service } = await harness(QUIET)
    expect((await ledger.getExpectation('req-1'))!.requestLandedAt).toBe(NOW - 20 * QUIET)
    await service.tick(NOW)
    const notices = await ledger.queryNotifications({})
    expect(notices.filter(task => task.notificationId === 'quiet:req-1')).toHaveLength(1)
    // Second tick: the id is the dedupe key, so the notice is not duplicated.
    await service.tick(NOW + 60_000)
    expect((await ledger.queryNotifications({})).filter(task => task.notificationId === 'quiet:req-1')).toHaveLength(1)
  })

  it('does not notice a request that was answered on the board', async () => {
    const { ledger, service } = await harness(QUIET)
    await ledger.linkBoardReply('req-1', 'post-1', NOW - 30_000)
    await service.tick(NOW)
    expect((await ledger.queryNotifications({})).filter(task => task.notificationId === 'quiet:req-1')).toHaveLength(0)
  })

  it('stays silent when disabled (the shipped default)', async () => {
    const { ledger, service } = await harness()
    await service.tick(NOW)
    expect(await ledger.queryNotifications({})).toHaveLength(0)
  })
})
