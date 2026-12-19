/**
 * issue #4 — two board answers for one request.
 *
 * The rule, decided rather than inherited: the LATEST answer wins the pointer,
 * every earlier answer stays in `linkHistory` with its time, and replaying the
 * same post changes nothing. The display has to say so, because a single `msgId`
 * on the `reply:` line let the reader assume "first answer" or "the only answer".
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
import { describeBoardHistory, type ExpectationRecord } from '../src/expectations.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

/**
 * `:memory:` on purpose: a file-backed database leaves `-shm`/`-wal` handles open
 * until the owning fiber is disposed, and the teardown then intermittently fails
 * with EBUSY — a cleanup artefact that has nothing to do with what is under test.
 */
async function harness() {
  const root = await mkdtemp(join(tmpdir(), 's2s-board-history-'))
  dirs.push(root)
  const ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(sqliteStorage, { path: ':memory:' })
  const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility as never)
  return { ctx, ledger: new S2sLedger(ctx) }
}

const blank: ExpectationRecord = {
  requestId: 'req-1',
  msgId: 'm-1',
  fromSessionId: 'a',
  toSessionId: 'b',
  createdAt: 1000,
  requestLandedAt: 1000,
  deadlineAt: 600_000,
  notificationId: null,
  notifiedAt: null,
  notifyAttempts: 0,
  overdueAt: null,
  inferredReplyMsgId: null,
  explicitReplyMsgId: null,
  boardReplyPostId: null,
  boardReplyAt: null,
  replyLandedAt: null,
  cancelledAt: null,
  linkHistory: [],
  revision: 0,
} as ExpectationRecord

describe('board answers for one request (issue #4)', () => {
  it('points at the latest answer, keeps both in history, and ignores a replay', async () => {
    const { ledger } = await harness()
    await ledger.open()
    await ledger.record({ msgId: 'm-1', from: 'a', to: 'b', text: 'please answer' })
    await ledger.recordExpectation({ requestId: 'req-1', msgId: 'm-1', fromSessionId: 'a', toSessionId: 'b', createdAt: 1000 })

    expect(await ledger.linkBoardReply('req-1', 'post-1', 2000)).toEqual({ outcome: 'linked' })
    expect(await ledger.linkBoardReply('req-1', 'post-2', 3000)).toEqual({ outcome: 'linked' })
    const row = (await ledger.getExpectation('req-1'))!
    expect(row.boardReplyPostId).toBe('post-2') // latest wins
    expect(row.boardReplyAt).toBe(3000)
    expect(row.linkHistory).toHaveLength(2) // both answers survive

    // A replayed answer is idempotent: no duplicate history entry.
    expect(await ledger.linkBoardReply('req-1', 'post-2', 3000)).toEqual({ outcome: 'already-linked' })
    expect((await ledger.getExpectation('req-1'))!.linkHistory).toHaveLength(2)

    // And the display says all of it, with times, instead of one bare msgId.
    const text = describeBoardHistory((await ledger.getExpectation('req-1'))!).join('\n')
    expect(text).toContain('latest answer = post-2')
    expect(text).toContain('latest wins')
    expect(text).toContain('post-1 at 1970-01-01T00:00:02.000Z')
    expect(text).toContain('post-2 at 1970-01-01T00:00:03.000Z')
    expect(text).toContain('2 answer(s)')
    await ledger.close()
  })

  it('prints nothing when no board answer is linked', () => {
    expect(describeBoardHistory(blank)).toEqual([])
  })
})