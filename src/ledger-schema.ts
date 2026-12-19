/**
 * The ledger domain: the durable record of what s2s sent and what became of it.
 *
 * This module is the **single declaration site** for the domain's identity,
 * its record schemas, and the numeric constants the rest of the ledger reads.
 * Everything else (the runtime in `ledger.ts`, the tools, the tests) imports
 * from here rather than restating a field list or a default, so a change to
 * the shape happens in one place.
 *
 * Why the ledger exists at all: a delivery's *truth* is the target session's
 * log — the ledger is an **index and cache over it**, never a second source of
 * truth. That is why the `sessions` table is explicitly rebuildable and why
 * nothing here is allowed to become the only copy of a fact.
 *
 * @module dsh-s2s/ledger-schema
 */

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { expectationRecordSchema, type ExpectationRecord } from './expectations.ts'
import { BATCHES_TABLE, batchRecordSchema, type BatchRecord } from './batch.ts'

/** Domain name; also the backend unit name. Must match the storage `UNIT_NAME_RE`. */
export const LEDGER_DOMAIN = 's2s'

/** Domain format version. Bumped only for breaking layout changes (see §13.1b/R16). */
export const LEDGER_DOMAIN_VERSION = 1

/** Table holding one record per message. */
export const MESSAGES_TABLE = 'messages'

/** Table holding the session index cache. */
export const SESSIONS_TABLE = 'sessions'

/**
 * Table holding request/reply expectations (C2).
 *
 * A **new independent table**, which per §3.6.1 of the plan is not a breaking
 * layout change: `LEDGER_DOMAIN_VERSION` stays put, and the migration check is
 * "the old ledger still opens and old messages still read back".
 */
export const EXPECTATIONS_TABLE = 'expectations'

/**
 * Table holding persisted notification tasks (C3).
 *
 * The row is written **before** the send and marked delivered **after** it, so a
 * crash can only repeat a notification, never lose one. That is the at-least-once
 * guarantee §3.7.1 requires, and the reason this is a table rather than a
 * `notifiedAt` flag on the expectation.
 */
export const NOTIFICATIONS_TABLE = 'notifications'

/**
 * One notification task: write `pending`, attempt delivery, then mark
 * `delivered`. `attempts > 1` is the measurable duplicate window.
 */
export const notificationRecordSchema = z.object({
  /** `notif-<requestId>` — stable idempotency key (§3.7.1). */
  notificationId: z.string().min(1),
  requestId: z.string().min(1),
  /** Recipient: the session that is waiting for the reply. */
  fromSessionId: z.string().min(1),
  /** The peer that did not reply in time (kept for the text/diagnosis). */
  toSessionId: z.string().min(1),
  createdAt: z.number(),
  /** When the deadline passed (the notification is not due before this). */
  dueAt: z.number(),
  state: z.enum(['pending', 'delivered']),
  attempts: z.number().int().min(0).default(0),
  lastAttemptAt: z.number().nullish(),
  deliveredAt: z.number().nullish(),
  lastError: z.string().nullish(),
  revision: z.number().int().min(0).default(0),
})

/** One notification task row. */
export type NotificationRecord = z.infer<typeof notificationRecordSchema>

/**
 * Message lifecycle states.
 *
 * This is the **single definition** of the state set (the plan's §12.3 state
 * machine is the prose form of it). `timeout` is deliberately absent: it had no
 * inbound transition — expiry routes to `queued` (retry) or `dead_letter`, so a
 * `timeout` row could never be written and a reader could never match it.
 */
export const MESSAGE_STATUSES = [
  'queued',
  'delivering',
  'inboxed',
  'landed',
  'consumed',
  'legacy_unverifiable',
  'dead_letter',
  'cancelled',
] as const

/** Terminal statuses: a record here must never be advanced or revived. */
export const TERMINAL_STATUSES = ['dead_letter', 'cancelled', 'legacy_unverifiable'] as const

/**
 * Numeric constants. The plan (§13.1b) requires these to have exactly one
 * definition site; import them instead of writing the number again.
 */
export const LEDGER_LIMITS = {
  /** How long a target log may stay unreadable before `landed` is judged unreachable. */
  landedDeadlineMs: 24 * 60 * 60 * 1000,
  /**
   * How often the ledger sweeps on its own (T24).
   *
   * The sweep is what makes `landedDeadlineMs` real: a deadline is only reached
   * if something advances the clock, and before this the only caller of
   * `reconcile()` was a tool a human had to invoke. An hour is frequent enough
   * that a 24 h deadline is honoured to within ~4%, and rare enough that the
   * cost is a log decode per tracked target per hour, not a poll.
   */
  sweepIntervalMs: 60 * 60 * 1000,
  /** Delivery attempts before a message is dead-lettered. */
  maxRetries: 3,
  /** Rolling retention window for the ledger. */
  retentionDays: 30,
  /** Row cap for the ledger (whichever of this and `retentionDays` hits first). */
  retentionRows: 10000,
  /** TTL for a `reconcile()` log read. */
  reconcileTtlMs: 5000,
  /**
   * Shorter TTL for a reconcile read that **failed**.
   *
   * A momentarily unreadable log usually recovers quickly; caching the failure
   * for the full `reconcileTtlMs` would keep the row at a stale `inboxed` purely
   * because nobody looked again — the gap would sustain itself.
   */
  reconcileFailureTtlMs: 500,
  /** Sessions reconciled in one request. */
  maxSessionsPerRequest: 8,
  /**
   * How far the target log may advance past a handed-over row before that row is
   * judged **skipped** rather than still pending.
   *
   * ★ Why a log-offset bound and not a wall clock (measured 2026-11-29): a
   * `followup` message lands in the target's `agent.inbox.nextTurn`, which is
   * drained by whichever turn the host starts next — and ONE TURN DOES NOT
   * CONSUME ONE MESSAGE. On gochat `1696f9ef` across 57 turns, 16 turns consumed
   * more than one message (one consumed nine), 23 consumed exactly one and 18
   * consumed none; two messages queued at 12:22Z and 12:27Z were never consumed
   * while the session went on for another 12 minutes' worth of steps. A clock
   * deadline would have to guess how busy the target is. A log offset does not:
   * "the log has moved N records past me and I am still not in it" is a fact
   * anyone can recompute from the same log, and it is immune to how long turns
   * happen to take.
   *
   * 2000 is chosen against the measured shape, not for roundness: the same
   * session wrote ~140 records in 139 s of active work, so 2000 records is
   * roughly 30 min of that session's chattiest stretch — far past every observed
   * legitimate wait (max observed 41.6 min of WALL time were turns that were
   * themselves writing thousands of records), and far short of the 19-minute
   * silent stall where nothing was written at all. The bound only fires when the
   * log is still being written, so a genuinely stalled session never trips it.
   */
  skipWhenLogAdvancePast: 2000,
  /** Fallback thaw for a handover gate left frozen by a crashed roll. */
  rollTimeoutMs: 600000,
  /** Longest message body stored; longer text is truncated and flagged. */
  textMaxChars: 8000,
  /** Clamp for a `nextAttemptAt` implausibly far in the future (clock jump guard). */
  nextAttemptAtClampMs: 24 * 60 * 60 * 1000,
  /**
   * Retry backoff, first step (T18). The delay after attempt *n* is
   * `retryBackoffBaseMs * 2^(n-1)`, capped at {@link retryBackoffMaxMs}.
   *
   * Why exponential and not a constant: a message that fails because the target
   * has no live agent fails identically on every retry until something changes.
   * A constant delay retries at a fixed rate forever, which is the behaviour this
   * replaces; doubling gives the change a chance to arrive before the next try.
   */
  retryBackoffBaseMs: 2_000,
  /**
   * Ceiling for one backoff step (T18). Without a ceiling the 20th attempt would
   * schedule a retry 12 days out — far past the 24 h zombie deadline, so the row
   * would be judged dead long before its own retry was due. The cap keeps a retry
   * inside the window in which the row can still be rescued.
   */
  retryBackoffMaxMs: 60 * 1000,
  /**
   * How often the lifecycle looks for **due** retries (T19).
   *
   * This is a fallback, not a poll: it asks the ledger which queued rows have
   * reached their `nextAttemptAt` and only then drains those sessions. "Fallback"
   * means it wakes by itself instead of waiting for an `agent/created` event; it
   * does not mean it rescans everything blindly. A blind rescan would pull each
   * backed-off message every 30 s just to refuse it again, filling the refusal
   * diagnostics with noise that hides real delivery failures.
   */
  retryIntervalMs: 30 * 1000,
} as const

/** Message status as a value type. */
export type MessageStatus = (typeof MESSAGE_STATUSES)[number]

/**
 * One ledger row: a message s2s was asked to deliver, plus the state derived
 * for it. Fields marked optional in the plan are `.nullish()` rather than
 * `.optional()` — the medium round-trips JSON, and a cleared field must be
 * storable as an explicit `null`, not only as an absent key.
 */
export const messageRecordSchema = z.object({
  /** Primary key and idempotency key. */
  msgId: z.string().min(1),
  /** Sender label (the tool's `from`, or an agent id). */
  from: z.string(),
  /** Target **as addressed** (name or session id), kept to audit how it was named at the time. */
  to: z.string(),
  /**
   * Resolution snapshot. Written at `markInboxed()`; `null` while queued.
   * If an implementation pre-resolves, it must also stamp `resolvedAt`.
   */
  resolvedSessionId: z.string().nullish(),
  /** When the pre-resolution happened, if any. */
  resolvedAt: z.number().nullish(),
  /** Stable identity; P3 fills these, P2 leaves them `null` (contract, not an oversight). */
  fromLineage: z.string().nullish(),
  toLineage: z.string().nullish(),
  /** Body, truncated to `LEDGER_LIMITS.textMaxChars`. */
  text: z.string(),
  /** True when `text` was shortened; the original length is not stored. */
  truncated: z.boolean().default(false),
  /** Enqueue epoch ms. */
  createdAt: z.number(),
  /** Last state-change epoch ms. */
  updatedAt: z.number(),
  /**
   * Monotonic revision, bumped on every state change (T23).
   *
   * This is the compare-and-swap token: a writer that read revision *n* may only
   * write if the stored row is still at *n*. Without it, serialization would be
   * the *only* defence, and any future caller that forgets to go through the
   * chain could silently resurrect a stale decision. Optional so rows written
   * before this field existed still load; treat a missing value as 0.
   */
  revision: z.number().int().min(0).default(0),
  /** Delivery attempts so far. */
  attempts: z.number().int().min(0),
  /** Attempt budget for this row. */
  maxRetries: z.number().int().min(0),
  /** Earliest epoch ms at which the next attempt is allowed. */
  nextAttemptAt: z.number(),
  status: z.enum(MESSAGE_STATUSES),
  /** `seq` of the target-log `user/message` that matched this `msgId`. */
  landedSeq: z.number().nullish(),
  /** Context label from the sender. */
  replyTo: z.string().nullish(),
  /** Last failure reason — auditable, not merely a boolean. */
  lastError: z.string().nullish(),
  /**
   * When the target log first became unreadable. Cleared on a successful read.
   * Persisted on purpose: kept only in memory it would reset across a restart
   * and a zombie row would never reach its deadline.
   */
  unreadableSince: z.number().nullish(),
  /**
   * The target log's high-water `seq` at the moment this row became `inboxed`.
   *
   * This is the anchor for the skip judgement: a row that was handed over when
   * the log stood at N and is still absent from it after the log has moved
   * `skipWhenLogAdvancePast` records was never claimed by a turn. Comparing
   * against a recorded offset rather than a clock makes the judgement
   * recomputable from the same log by anyone.
   *
   * `nullish` on purpose: rows written before this field existed carry no
   * anchor, and an unanchored row is never judged (see `reconcile`).
   */
  inboxedAt: z.number().nullish(),
})

/** One ledger row. */
export type MessageRecord = z.infer<typeof messageRecordSchema>

/**
 * One row of the session index cache. This table is **derived data**: it is
 * rebuilt from `sessionQuery` plus the logs, so losing it costs a rebuild and
 * never a fact.
 */
export const sessionRecordSchema = z.object({
  sessionId: z.string().min(1),
  /** Most recently observed title; absent when the session has none yet. */
  title: z.string().nullish(),
  workspaceDir: z.string(),
  /** Last observed activity epoch ms. */
  lastSeenAt: z.number(),
  /** Last event type observed — the raw material for `s2s_digest`. */
  lastEventType: z.string().nullish(),
  /** Whether a turn is still open (no closing `turn/end`). */
  openTurn: z.boolean().default(false),
})

/** One session-cache row. */
export type SessionRecord = z.infer<typeof sessionRecordSchema>

/**
 * The ledger domain declaration.
 *
 * `invalidRecords` is deliberately **left at the default (reject)**: a corrupt
 * record fails the whole `open` with `invalid-record` naming the table and key.
 * That is the right behaviour for `messages`, which is authoritative — quietly
 * dropping the row that explained a delivery would hide the very thing the
 * ledger exists to show. The cost is that one damaged `sessions` row also
 * blocks the open; since `sessions` is rebuildable, a future revision can move
 * that table behind a separate domain (or take `backup-and-skip` and accept the
 * looser guarantee for `messages` too — the option is domain-wide, not per
 * table, so the two cannot be set independently here).
 */
export const ledgerDomain = defineDomain({
  name: LEDGER_DOMAIN,
  version: LEDGER_DOMAIN_VERSION,
  tables: {
    // The phantom key parameter is the **key space**, not one key: passing
    // `'msgId'` would type every lookup as the literal `"msgId"` and reject real
    // ids. Caught by `pnpm run typecheck` the moment the ledger used the table.
    [MESSAGES_TABLE]: domainTable<string, MessageRecord>(messageRecordSchema),
    [SESSIONS_TABLE]: domainTable<string, SessionRecord>(sessionRecordSchema),
    [EXPECTATIONS_TABLE]: domainTable<string, ExpectationRecord>(expectationRecordSchema),
    [NOTIFICATIONS_TABLE]: domainTable<string, NotificationRecord>(notificationRecordSchema),
    [BATCHES_TABLE]: domainTable<string, BatchRecord>(batchRecordSchema),
  },
})

/** Table key types, recovered from the spec for callers that build keys. */
export type LedgerTables = {
  readonly messages: MessageRecord
  readonly sessions: SessionRecord
  readonly expectations: ExpectationRecord
  readonly notifications: NotificationRecord
  readonly batches: BatchRecord
}
