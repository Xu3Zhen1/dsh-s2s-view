/**
 * C3 — the periodic observer that turns a passed deadline into an overdue state
 * and one durable notification task (§3.7).
 *
 * Why a timer and not a read-time calculation: a deadline that only advances when
 * someone calls `s2s_status` is documentation, not behaviour. The sweep runs on
 * its own clock and persists what it decides.
 *
 * Delivery guarantee, stated rather than implied (§3.7.1):
 *
 *   - the task row is written `pending` **before** the send and marked
 *     `delivered` **after** it, so a crash between those two points can only
 *     **repeat** a notification — it can never silently drop one;
 *   - therefore this is **at-least-once**, with a duplicate window between the
 *     send and the mark. Nothing here may claim exactly-once: the delivery
 *     channel (`broker.deliver` / the dormant mailbox) offers no idempotency, and
 *     `attempts > 1` is the observable trace of a repeat.
 *
 * The `notificationId` is derived from the request id, so a replayed sweep finds
 * the same task instead of creating a second one.
 *
 * @module dsh-s2s/expectations-timer
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { notificationText } from './expectations.ts'
import { batchNotificationText, batchProgress, batchTopic } from './batch.ts'
import { S2sBoard } from './board.ts'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { S2sLedger } from './ledger.ts'
import type { NotificationRecord } from './ledger-schema.ts'

/** Default sweep interval. Shorter than the shortest deadline so a deadline is never late by more than one tick. */
export const EXPECTATIONS_TICK_MS = 30_000

/** Service configuration. */
export interface ExpectationsConfig {
  /**
   * Sweep interval (ms). `0` disables the timer — tests drive `tick()` with a
   * pinned clock instead of waiting on wall time (the repo's T24 idiom).
   */
  readonly timerIntervalMs?: number
}

/** One tick's outcome. Every counter is reported, including the zeros (G9). */
export interface ExpectationTickResult {
  readonly ran: boolean
  /** Why the pass did not run, when it did not. */
  readonly reason?: string
  readonly markedOverdue: number
  readonly enqueued: number
  readonly delivered: number
  readonly failed: number
  /** Rows already overdue (their task should already exist). */
  readonly alreadyOverdue: number
  /** Rows examined and correctly not due — not a failure. */
  readonly skipped: number
}

/** What the service reports about itself, for `s2s_status`. */
export interface ExpectationsStatus {
  readonly timerArmed: boolean
  readonly intervalMs: number
  readonly ticks: number
  readonly lastTickAt?: number
  readonly lastResult?: ExpectationTickResult
}

/**
 * Sweep expectations and deliver their notifications.
 *
 * The service is mounted unconditionally and degrades loudly: a host without the
 * ledger reported `ledger-not-open`, never "nothing overdue".
 */
export class S2sExpectationsService extends Service {
  private timer: ReturnType<typeof setInterval> | undefined
  private inFlight = false
  private ticks = 0
  private lastTickAt: number | undefined
  private lastResult: ExpectationTickResult | undefined
  private readonly timerIntervalMs: number

  /**
   * @param ctx - cordis context.
   * @param config - timer tuning.
   */
  constructor(ctx: Context, config: ExpectationsConfig = {}) {
    super(ctx, 's2sExpectations')
    this.timerIntervalMs = config.timerIntervalMs ?? EXPECTATIONS_TICK_MS
    if (this.timerIntervalMs > 0) {
      this.timer = setInterval(() => { void this.tick() }, this.timerIntervalMs)
      // `unref()` so the timer never keeps a shutdown alive (same idiom as the
      // ledger sweep and the schedule service).
      this.timer.unref?.()
      ctx.effect(() => () => {
        if (this.timer !== undefined) clearInterval(this.timer)
        this.timer = undefined
      })
    }
  }

  /** The ledger, when it exists and is open. */
  private ledger(): S2sLedger | undefined {
    const ledger = this.ctx.get('s2sLedger') as S2sLedger | undefined
    if (ledger === undefined || !ledger.isOpen) return undefined
    return ledger
  }

  /** What this service can say about itself. */
  status(): ExpectationsStatus {
    return {
      timerArmed: this.timerIntervalMs > 0,
      intervalMs: this.timerIntervalMs,
      ticks: this.ticks,
      ...(this.lastTickAt === undefined ? {} : { lastTickAt: this.lastTickAt }),
      ...(this.lastResult === undefined ? {} : { lastResult: this.lastResult }),
    }
  }

  /**
   * One pass: sweep overdue expectations, then deliver every pending task.
   *
   * Re-entrancy is refused rather than queued: two overlapping passes would each
   * attempt the same task and manufacture the duplicate window by design instead
   * of by crash.
   * @param now - epoch ms to judge deadlines against (tests pin it).
   */
  async tick(now: number = Date.now()): Promise<ExpectationTickResult> {
    if (this.inFlight) {
      return { ran: false, reason: 'previous tick still running', markedOverdue: 0, enqueued: 0, delivered: 0, failed: 0, alreadyOverdue: 0, skipped: 0 }
    }
    this.inFlight = true
    try {
      const ledger = this.ledger()
      if (ledger === undefined) {
        const result: ExpectationTickResult = { ran: false, reason: 'ledger-not-open (no expectation store to sweep)', markedOverdue: 0, enqueued: 0, delivered: 0, failed: 0, alreadyOverdue: 0, skipped: 0 }
        this.afterPass(now, result)
        return result
      }
      const swept = await ledger.sweepOverdueExpectations(now, ledger.expectationDeadlineMs)
      // ★ Batch deadlines are concluded HERE, not on the owner's next tool call:
      // the whole point of a batch is that the owner is busy, so a conclusion that
      // needed the owner to look would never arrive. `closeBatchIfReady` does the
      // atomic claim, and the notification row it inserts is picked up by the
      // pending-notifications loop below — same channel, same at-least-once window.
      await this.sweepBatches(ledger, now)
      let delivered = 0
      let failed = 0
      for (const task of await ledger.pendingNotifications()) {
        const begun = await ledger.beginNotificationAttempt(task.notificationId, now)
        if (begun === undefined) continue
        const failure = await this.deliver(begun)
        if (failure === undefined) {
          if (await ledger.markNotificationDelivered(begun.notificationId, Date.now())) delivered += 1
          else failed += 1
        } else {
          await ledger.markNotificationFailed(begun.notificationId, failure)
          failed += 1
        }
      }
      const result: ExpectationTickResult = {
        ran: true,
        markedOverdue: swept.marked,
        enqueued: swept.enqueued,
        delivered,
        failed,
        alreadyOverdue: swept.alreadyOverdue,
        skipped: swept.skipped,
      }
      this.afterPass(now, result)
      return result
    } finally {
      this.inFlight = false
    }
  }

  /** Record the pass for the status surface. */
  private afterPass(now: number, result: ExpectationTickResult): void {
    this.ticks += 1
    this.lastTickAt = now
    this.lastResult = result
  }

  /**
   * Hand one notification to its recipient.
   *
   * A live agent gets it through the broker (the same in-process hand-over every
   * s2s message uses); a dormant one through the durable mailbox. Both write the
   * message into the recipient's inbox, which is where a turn will see it — this
   * never touches another session's log directly (I3).
   * @returns `undefined` on success, or a reason string on failure.
   */
  private async deliver(task: NotificationRecord): Promise<string | undefined> {
    const ledger = this.ledger()
    const record = ledger === undefined ? undefined : await ledger.getExpectation(task.requestId)
    // A batch notification rides this same channel (issue #5): one notice for N
    // results, so its text comes from the batch row — there is no expectation
    // behind it, and the expectation branch would have invented an "OVERDUE" line.
    const batch = record !== undefined || ledger === undefined ? undefined : await ledger.getBatch(task.requestId)
    let text: string
    if (batch !== undefined && ledger !== undefined) {
      const authors = await this.batchAuthors(batch.batchId)
      const progress = batchProgress(batch, authors)
      text = batchNotificationText(batch, progress, batch.status === 'complete' ? 'complete' : 'timed-out')
    } else {
      text = record === undefined
        ? '[s2s-expect] requestId=' + task.requestId + ' — this request is OVERDUE and needs no action.'
        : notificationText(record, task.dueAt)
    }
    const msgId = task.notificationId
    const from = 'dsh-s2s'
    const broker = this.ctx.get('s2sBroker') as { deliver?: (sessionId: string, input: { from: string; text: string; msgId: string; replyTo?: string }) => { state?: string } } | undefined
    if (broker !== undefined && typeof broker.deliver === 'function') {
      try {
        const handed = broker.deliver(task.fromSessionId, { from, text, msgId, replyTo: task.requestId })
        if (handed.state !== 'absent') return undefined
      } catch (error) {
        // Fall through to the durable mailbox: a live hand-over that threw is not
        // evidence the target is unreachable.
        const reason = String(error instanceof Error ? error.message : error)
        const queued = await this.queue(task, from, text, msgId)
        return queued === undefined ? undefined : reason + ' / mailbox: ' + queued
      }
    }
    return this.queue(task, from, text, msgId)
  }

  /** The board holding batch submissions (same default the tools use). */
  private board(): S2sBoard {
    return new S2sBoard(join(homedir(), '.dsh', 's2s', 'board.json'))
  }

  /** Submission authors for one batch topic; a read failure reads as "none seen". */
  private async batchAuthors(batchId: string): Promise<string[]> {
    try {
      const posts = await this.board().list({ topic: batchTopic(batchId), limit: 100 })
      return posts.map(post => post.author).filter((author): author is string => typeof author === 'string')
    } catch {
      return []
    }
  }

  /**
   * Conclude every open batch whose deadline has passed.
   *
   * Only past-deadline batches are touched, so the common tick does no extra I/O.
   * A batch that is already closed or claimed is skipped before any read — the
   * claim itself is atomic, this is just to avoid pointless work.
   * @param ledger - the open ledger.
   * @param now - epoch ms.
   */
  private async sweepBatches(ledger: S2sLedger, now: number): Promise<void> {
    for (const batch of await ledger.listBatches()) {
      if (batch.status !== 'open' || batch.claimedAt != null || now < batch.deadlineAt) continue
      try {
        await ledger.closeBatchIfReady(batch.batchId, await this.batchAuthors(batch.batchId), now)
      } catch {
        // A failed conclusion is retried next tick; the notification row exists
        // only once the claim succeeded, so nothing is duplicated by retrying.
        continue
      }
    }
  }

  /** Queue into the dormant mailbox. */
  private async queue(task: NotificationRecord, from: string, text: string, msgId: string): Promise<string | undefined> {
    const lifecycle = this.ctx.get('s2sLifecycle') as { queueForDormant?: (entry: { sessionId: string; from: string; text: string; msgId: string; replyTo?: string }) => Promise<unknown> } | undefined
    if (lifecycle === undefined || typeof lifecycle.queueForDormant !== 'function') {
      return 'no delivery channel (neither a live broker hand-over nor a dormant mailbox); NOT delivered'
    }
    try {
      const outcome = await lifecycle.queueForDormant({ sessionId: task.fromSessionId, from, text, msgId, replyTo: task.requestId })
      const kind = (outcome as { kind?: string } | undefined)?.kind
      if (kind === 'refused' || kind === 'failed') return 'mailbox refused the notification (' + String(kind) + ')'
      return undefined
    } catch (error) {
      return 'mailbox threw: ' + String(error instanceof Error ? error.message : error)
    }
  }
}
