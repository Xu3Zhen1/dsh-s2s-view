/**
 * issue #5 — batch collection: N results in, ONE wake out.
 *
 * The properties that make the promise real are all in the ledger, so they are
 * tested there: reuse/conflict on `open`, the atomic single claim, the timeout
 * conclusion, and the fact that a late result cannot move a closed batch.
 * The tool layer adds membership checks and board writes on top; its dedupe rule
 * (same text = replay, different text = refuse) is stated in the tool and will be
 * exercised live.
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
import { batchNotificationId, batchProgress, batchReadiness, type BatchRecord } from '../src/batch.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

async function harness() {
  const root = await mkdtemp(join(tmpdir(), 's2s-batch-'))
  dirs.push(root)
  const ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(sqliteStorage, { path: ':memory:' })
  const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility as never)
  return { ctx, ledger: new S2sLedger(ctx) }
}

const members = ['s-a', 's-b']

describe('batch collection (issue #5)', () => {
  it('reuses an identical open batch and refuses a changed member list', async () => {
    const { ledger } = await harness()
    await ledger.open()
    const first = await ledger.openBatch({ ownerSessionId: 'owner', key: 'k1', members, now: 1000 })
    expect(first.outcome).toBe('created')
    const again = await ledger.openBatch({ ownerSessionId: 'owner', key: 'k1', members, now: 2000 })
    expect(again.outcome).toBe('reused')
    expect(again.batch!.batchId).toBe(first.batch!.batchId)
    // Same key, different members: reusing it would collect into a spec the caller changed.
    const conflict = await ledger.openBatch({ ownerSessionId: 'owner', key: 'k1', members: ['s-a'], now: 3000 })
    expect(conflict.outcome).toBe('conflict')
    // A different owner is a different collection, even with the same key.
    const other = await ledger.openBatch({ ownerSessionId: 'owner2', key: 'k1', members, now: 3000 })
    expect(other.outcome).toBe('created')
    await ledger.close()
  })

  it('claims exactly one notification when the last member submits', async () => {
    const { ledger } = await harness()
    await ledger.open()
    const opened = await ledger.openBatch({ ownerSessionId: 'owner', key: 'k2', members, now: 1000, timeoutMs: 60_000 })
    const id = opened.batch!.batchId

    const partial = await ledger.closeBatchIfReady(id, ['s-a'], 2000)
    expect(partial.outcome).toBe('not-ready')
    if (partial.outcome === 'not-ready') expect(partial.missing).toEqual(['s-b'])

    const done = await ledger.closeBatchIfReady(id, ['s-a', 's-b'], 3000)
    expect(done.outcome).toBe('claimed')
    if (done.outcome === 'claimed') {
      expect(done.concluded).toBe('complete')
      expect(done.batch.status).toBe('complete')
      expect(done.batch.missing).toEqual([])
    }
    // The claim is the only thing that may create a notification, so the second
    // attempt — a concurrent submit or a replayed sweep — must add nothing.
    const replay = await ledger.closeBatchIfReady(id, ['s-a', 's-b'], 4000)
    expect(replay.outcome).toBe('already-closed')
    const pending = await ledger.pendingNotifications()
    expect(pending.filter(task => task.notificationId === batchNotificationId(id))).toHaveLength(1)
    await ledger.close()
  })

  it('concludes a past-deadline batch as timed-out, naming who is missing', async () => {
    const { ledger } = await harness()
    await ledger.open()
    const opened = await ledger.openBatch({ ownerSessionId: 'owner', key: 'k3', members, now: 1000, timeoutMs: 1000 })
    const id = opened.batch!.batchId
    const late = await ledger.closeBatchIfReady(id, ['s-a'], 5000) // deadline was 2000
    expect(late.outcome).toBe('claimed')
    if (late.outcome === 'claimed') {
      expect(late.concluded).toBe('timed-out')
      expect(late.batch.missing).toEqual(['s-b'])
    }
    // A result arriving after the close is evidence on the board, not a new verdict.
    const after = await ledger.closeBatchIfReady(id, ['s-a', 's-b'], 6000)
    expect(after.outcome).toBe('already-closed')
    await ledger.close()
  })

  it('does not count a non-member, and does not silently drop it either', async () => {
    const record = {
      batchId: 'b', key: 'k', ownerSessionId: 'owner', members, createdAt: 0, deadlineAt: 1000,
      title: null, status: 'open', claimedAt: null, closedAt: null, missing: [], revision: 0,
    } as BatchRecord
    const progress = batchProgress(record, ['s-a', 'stranger'])
    expect(progress.submitted).toEqual(['s-a'])
    expect(progress.missing).toEqual(['s-b'])
    expect(progress.strangers).toEqual(['stranger'])
    expect(batchReadiness(record, progress, 10).ready).toBe(false)
    expect(batchReadiness(record, progress, 2000)).toEqual({ ready: true, concludeAs: 'timed-out', missing: ['s-b'] })
  })
})