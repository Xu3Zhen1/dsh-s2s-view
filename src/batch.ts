/**
 * Batch collection (issue #5): many sessions send results, the owner is woken ONCE.
 *
 * ★ The problem this exists for is not "too many messages" — it is that every
 * message is its own wake. Measured on this host: N inbound messages produce N
 * queued turns, each a separate model call, even when the visible body is empty
 * (issue #5 observed 4 messages → 4 calls with 0-character replies). And
 * `s2s_expectations` is per-request by design, so 8 workers would mean 8 waits and
 * 8 overdue notices — nothing merges them.
 *
 * Design decisions, each chosen against an alternative:
 *   - **Submissions do not send messages.** They land on the shared board under
 *     `batch:<id>`; only one notification ever leaves for the whole batch.
 *   - **Results are board posts, not a new store.** The board already gives
 *     durability, idempotent replay and two-sided readability; a second payload
 *     store would only add a second way for the truth to diverge.
 *   - **One notification is claimed, not sent on completion.** Claiming is a CAS on
 *     the batch row, so two workers finishing together (or a replayed sweep) still
 *     produce exactly one notification attempt.
 *   - **A late submission is kept, never published.** It is a board post, so it is
 *     readable; the batch conclusion (deadline, missing list) does not move.
 *   - **No exactly-once promise.** The ledger and the host are not one transaction;
 *     the notification shares the expectations channel's at-least-once window, and
 *     a crash between claim and delivery can repeat — never silently drop.
 * @module dsh-s2s/batch
 */

import { z } from 'zod'

/** Table name inside the `s2s` domain. */
export const BATCHES_TABLE = 'batches'

/** How a batch concluded. `open` means still accepting results. */
export const BATCH_STATUSES = ['open', 'complete', 'timed-out'] as const
export type BatchStatus = typeof BATCH_STATUSES[number]

/** Default collection window: one hour, matching how派工 usually runs. */
export const DEFAULT_BATCH_TIMEOUT_MS = 60 * 60 * 1000

/** Upper bound on members per batch — a wake-once promise with 500 members is a lie. */
export const MAX_BATCH_MEMBERS = 64

/**
 * One batch row.
 *
 * `key` is the caller's own task key: (owner, key) is the identity of "this
 * collection", so a retry from the same owner with the same members reuses the
 * batch instead of opening a second one.
 */
export const batchRecordSchema = z.object({
  batchId: z.string().min(1),
  /** Caller-supplied task key; unique per owner among open batches. */
  key: z.string().min(1),
  /** Real session id of the owner (never a free-text label). */
  ownerSessionId: z.string().min(1),
  /** Real session ids expected to submit, in the order given. */
  members: z.array(z.string().min(1)).min(1).max(MAX_BATCH_MEMBERS),
  createdAt: z.number(),
  /** Absolute deadline, materialized at open — never recomputed (a retry must not extend it). */
  deadlineAt: z.number(),
  /** Optional free-text title, shown in the notification. */
  title: z.string().nullish(),
  status: z.enum(BATCH_STATUSES).default('open'),
  /** Set once, by the CAS that earns the right to send the single notification. */
  claimedAt: z.number().nullish(),
  /** Set with the claim. */
  closedAt: z.number().nullish(),
  /** Members that had not submitted when the batch closed. Empty for a complete batch. */
  missing: z.array(z.string()).default([]),
  revision: z.number().int().min(0).default(0),
})

/** One batch row. */
export type BatchRecord = z.infer<typeof batchRecordSchema>

/** The board topic holding one batch's submissions. */
export function batchTopic(batchId: string): string {
  return 'batch:' + batchId
}

/** The notification id for a batch — stable, so a replayed sweep cannot duplicate it. */
export function batchNotificationId(batchId: string): string {
  return 'batch:' + batchId
}

/** What is known about submissions right now. */
export interface BatchProgress {
  /** Distinct member session ids that have posted a result. */
  readonly submitted: readonly string[]
  /** Members that have not. */
  readonly missing: readonly string[]
  /** Submissions from sessions that are not members (kept, but never counted). */
  readonly strangers: readonly string[]
}

/**
 * Compute progress from the authors seen on the batch topic.
 *
 * A stranger's post is reported rather than dropped: silently ignoring it would
 * make "8 of 8 collected" true while a ninth session believes it contributed.
 * @param record - the batch.
 * @param authors - every author id that posted to the batch topic.
 * @returns submitted / missing / strangers, each in member order where applicable.
 */
export function batchProgress(record: BatchRecord, authors: readonly string[]): BatchProgress {
  const seen = new Set(authors)
  const members = new Set(record.members)
  const submitted = record.members.filter(member => seen.has(member))
  const missing = record.members.filter(member => !seen.has(member))
  const strangers = [...new Set(authors)].filter(author => !members.has(author))
  return { submitted, missing, strangers }
}

/** Why a batch is (not) ready to be concluded. */
export type BatchReadiness =
  | { readonly ready: true; readonly concludeAs: 'complete'; readonly missing: readonly string[] }
  | { readonly ready: true; readonly concludeAs: 'timed-out'; readonly missing: readonly string[] }
  | { readonly ready: false; readonly reason: 'still-collecting'; readonly missing: readonly string[] }

/**
 * Whether this batch should conclude now.
 *
 * Deadline is judged **before** completeness only for the ordering of the
 * conclusion, not the other way round: a batch that is missing members past its
 * deadline is `timed-out`, and one that filled in regardless is `complete` even
 * after the deadline (results that arrived before the claim still count).
 * @param record - the batch.
 * @param progress - submissions seen so far.
 * @param now - epoch ms.
 * @returns the readiness decision.
 */
export function batchReadiness(record: BatchRecord, progress: BatchProgress, now: number): BatchReadiness {
  if (progress.missing.length === 0) return { ready: true, concludeAs: 'complete', missing: [] }
  if (now >= record.deadlineAt) return { ready: true, concludeAs: 'timed-out', missing: progress.missing }
  return { ready: false, reason: 'still-collecting', missing: progress.missing }
}

/**
 * The single notification body for a batch.
 *
 * States what was collected, what is missing, and that it is one notice for the
 * whole batch — so the owner does not reply merely to stop a timer.
 * @param record - the batch being reported.
 * @param progress - the collected state at close.
 * @param concluded - how it closed.
 * @returns the message text.
 */
export function batchNotificationText(
  record: BatchRecord,
  progress: BatchProgress,
  concluded: 'complete' | 'timed-out',
): string {
  const head = '[s2s-batch] batch=' + record.batchId + (record.title === undefined || record.title === null ? '' : ' "' + record.title + '"')
  const counts = 'collected ' + progress.submitted.length + '/' + record.members.length
  const state = concluded === 'complete' ? 'COMPLETE' : 'TIMED OUT at ' + new Date(record.deadlineAt).toISOString()
  const missing = progress.missing.length === 0 ? 'none' : progress.missing.join(', ')
  return head + ' — ' + state + '\n'
    + counts + '; missing: ' + missing + '\n'
    + 'This is ONE notice for the whole batch (late results are kept on topic ' + batchTopic(record.batchId) + ' but do not change the conclusion).\n'
    + 'Read the full list with s2s_batch {action:"status", batch_id:"' + record.batchId + '"} — `collected` means stored and readable, not that the work was reviewed.'
}