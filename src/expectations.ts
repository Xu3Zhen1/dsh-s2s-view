/**
 * C2 — expectations: the request/reply half of the message ledger.
 *
 * Plan §3.3.2 splits a reply into two axes that must never be merged:
 *
 *   - **reply observation** is a fact: `none` / `inferred` / `explicit` /
 *     `explicit(awaiting-landing)` / `explicit(late)`
 *   - **expectation lifecycle** is a state machine: `pending` / `replied` /
 *     `overdue` / `cancelled`
 *
 * An inferred link therefore **renders** a candidate reply but does **not**
 * close the wait and does **not** stop overdue. Only an explicit link whose
 * reply has been confirmed `landed` in the requester's own log closes it.
 *
 * Nothing here reads a session log; the caller supplies whether the request and
 * the reply landed. That keeps this module pure and testable, and keeps the
 * single legitimate log read (`sessionQuery.readSession`, I3) in one place.
 *
 * @module dsh-s2s/expectations
 */

import { z } from 'zod'

/** Expectation lifecycle states. `overdue` is not terminal: a late reply can close it. */
export const EXPECTATION_STATUSES = ['pending', 'replied', 'overdue', 'cancelled'] as const
export type ExpectationStatus = (typeof EXPECTATION_STATUSES)[number]

/** How a reply was linked to its request. */
/**
 * How a reply was tied to a request.
 *
 * `board` exists because the C4 audit killed the alternative: an assistant answer
 * cannot be attributed to one request (688 turns, only 2% one-in-one-out), so
 * auto-return was dropped. A board post is different — the answering session
 * names the `requestId` itself, and the post is a durable artifact both sides can
 * read. That is an explicit link with a shared object behind it, not a guess, so
 * it may close the wait without any "landed in my log" step.
 */
export const LINK_SOURCES = ['explicit', 'inferred', 'board'] as const
export type LinkSource = (typeof LINK_SOURCES)[number]

/**
 * Provisional deadline, measured from the request's creation until C3 moves the
 * anchor to the actual landing time (§4 ruling 6: the default is to be measured,
 * not guessed — this value exists so the state machine is exercisable, and C3
 * must re-derive it).
 */
export const EXPECTATION_DEADLINE_MS = 10 * 60 * 1000

/**
 * One expectation row.
 *
 * `inferredReplyMsgId` and `explicitReplyMsgId` are **separate** on purpose: an
 * inferred candidate and a later explicit reply can both exist, and a single
 * overridable `repliedMsgId` would erase the earlier evidence (plan §3.6).
 */
export const expectationRecordSchema = z.object({
  /** Stable request id handed back to the requester. */
  requestId: z.string().min(1),
  /** The request's ledger `msgId`. */
  msgId: z.string().min(1),
  /** Real session identity of the requester (never a free-text `from` label). */
  fromSessionId: z.string().min(1),
  /** Real session identity of the target. */
  toSessionId: z.string().min(1),
  createdAt: z.number(),
  /** When the request itself was confirmed landed, if it ever was. */
  requestLandedAt: z.number().nullish(),
  /**
   * Absolute deadline, materialized when the landing time becomes known.
   * Nullish so rows written before C3 (and rows whose request never landed) load
   * unchanged — additive field, no domain version bump (§3.6.1).
   */
  deadlineAt: z.number().nullish(),
  /**
   * Stable idempotency key for the overdue notification (§3.7.1). Derived from
   * `requestId`, so a replayed sweep produces the same key rather than a new one.
   */
  notificationId: z.string().nullish(),
  /** When the notification was last confirmed handed over (readable evidence). */
  notifiedAt: z.number().nullish(),
  /** Notification delivery attempts; >1 is an allowed, observable repeat window. */
  notifyAttempts: z.number().int().min(0).default(0),
  /** When this expectation became overdue; kept even after a late reply. */
  overdueAt: z.number().nullish(),
  /** Inferred candidate reply (never closes the wait on its own). */
  inferredReplyMsgId: z.string().nullish(),
  /** Explicitly linked reply (the only link that may close the wait). */
  explicitReplyMsgId: z.string().nullish(),
  /** When the linked reply was confirmed landed in the requester's log. */
  replyLandedAt: z.number().nullish(),
  /**
   * The board post that answers this request, named by the answering session.
   *
   * Additive, like the other nullish fields: rows written before the board
   * existed load unchanged and simply have no board link.
   *
   * ★ This closes the wait WITHOUT a "landed in my log" step, and that is the
   * point: a board post is a durable artifact both sides read, addressed to the
   * request by the side that answered it. The C4 audit is why nothing weaker is
   * allowed to close — an assistant answer cannot be attributed to one request
   * (688 turns, 2% one-in-one-out), a named board post can.
   */
  boardReplyPostId: z.string().nullish(),
  /** When that board reply was recorded. */
  boardReplyAt: z.number().nullish(),
  cancelledAt: z.number().nullish(),
  /** Append-only decision trail (idempotent: replayed decisions are not re-added). */
  linkHistory: z.array(z.string()).default([]),
  /** CAS token, same discipline as message rows. */
  revision: z.number().int().min(0).default(0),
})

/** One expectation row. */
export type ExpectationRecord = z.infer<typeof expectationRecordSchema>

/** What the caller knows about the request and the reply, at read time. */
export interface ExpectationFacts {
  /** Epoch ms of the read. */
  readonly now: number
  /** Whether the request row is `landed` in the target's log. */
  readonly requestLanded: boolean
  /**
   * Whether the linked reply is `landed` in the requester's log.
   * `undefined` means the fact could not be read — never treated as "not landed".
   */
  readonly replyLanded: boolean | undefined
}

/** The computed, printable view of one expectation. */
export interface ExpectationView {
  readonly requestId: string
  readonly msgId: string
  readonly fromSessionId: string
  readonly toSessionId: string
  readonly status: ExpectationStatus
  /** Reply observation, independent of the lifecycle (§3.3.2). */
  readonly replyObservation:
    | 'none'
    | 'inferred'
    | 'explicit(awaiting-landing)'
    | 'explicit'
    | 'explicit(late)'
    | 'board'
    | 'board(late)'
    | 'unknown'
  readonly closing: boolean
  readonly linkSource: LinkSource | undefined
  readonly replyMsgId: string | undefined
  readonly overdueAt: number | undefined
  readonly reason: string | undefined
}

/**
 * Decide the lifecycle and the reply observation for one expectation.
 *
 * The closing rule is the whole point of this stage:
 *
 * ```
 * closes the wait = explicit link AND reply landed in the requester's log
 * overdue         = request landed AND past deadline AND not cancelled
 *                   AND no explicit link that landed before the deadline
 * ```
 * @param record - the stored expectation.
 * @param facts - read-time facts about the request and the reply.
 * @returns the computed view.
 */
export function computeExpectationStatus(record: ExpectationRecord, facts: ExpectationFacts): ExpectationView {
  const deadlineAt = (record.requestLandedAt ?? record.createdAt) + EXPECTATION_DEADLINE_MS
  const overdueAt = record.overdueAt ?? undefined
  const explicitId = record.explicitReplyMsgId ?? undefined
  const inferredId = record.inferredReplyMsgId ?? undefined
  const boardId = record.boardReplyPostId ?? undefined

  let replyObservation: ExpectationView['replyObservation']
  let linkSource: LinkSource | undefined
  let replyMsgId: string | undefined
  if (boardId !== undefined) {
    // The board answer wins the display: it is the newest and the most explicit
    // evidence available, and it is the one that actually closes the wait.
    linkSource = 'board'
    replyMsgId = boardId
    replyObservation = overdueAt !== undefined ? 'board(late)' : 'board'
  } else if (explicitId !== undefined) {
    linkSource = 'explicit'
    replyMsgId = explicitId
    if (facts.replyLanded === true) {
      replyObservation = overdueAt !== undefined ? 'explicit(late)' : 'explicit'
    } else if (facts.replyLanded === undefined) {
      replyObservation = 'unknown'
    } else {
      replyObservation = 'explicit(awaiting-landing)'
    }
  } else if (inferredId !== undefined) {
    linkSource = 'inferred'
    replyMsgId = inferredId
    replyObservation = facts.replyLanded === undefined ? 'unknown' : 'inferred'
  } else {
    replyObservation = 'none'
  }

  // Closing is explicit-only: an inferred candidate must not make an unanswered
  // request look answered (review ⑧), or an unrelated inbound message would let
  // a genuinely unanswered request escape its timeout.
  // A board link counts as explicit evidence: the answering side wrote the
  // requestId itself into a durable shared post, so there is nothing left to
  // infer and no log-landing step to wait for.
  const closing = boardId !== undefined || (linkSource === 'explicit' && facts.replyLanded === true)

  if (record.cancelledAt != null) {
    return { requestId: record.requestId, msgId: record.msgId, fromSessionId: record.fromSessionId, toSessionId: record.toSessionId, status: 'cancelled', replyObservation, closing: false, linkSource, replyMsgId, overdueAt, reason: 'cancelled' }
  }
  if (closing) {
    return { requestId: record.requestId, msgId: record.msgId, fromSessionId: record.fromSessionId, toSessionId: record.toSessionId, status: 'replied', replyObservation, closing: true, linkSource, replyMsgId, overdueAt, reason: undefined }
  }
  // A request that never landed cannot be overdue: that would blame the peer for
  // a delivery we have not confirmed (§4 ruling 6 — the clock starts at landing).
  if (!facts.requestLanded) {
    return { requestId: record.requestId, msgId: record.msgId, fromSessionId: record.fromSessionId, toSessionId: record.toSessionId, status: 'pending', replyObservation, closing: false, linkSource, replyMsgId, overdueAt, reason: 'request-not-landed (clock has not started)' }
  }
  if (overdueAt !== undefined || facts.now >= deadlineAt) {
    return { requestId: record.requestId, msgId: record.msgId, fromSessionId: record.fromSessionId, toSessionId: record.toSessionId, status: 'overdue', replyObservation, closing: false, linkSource, replyMsgId, overdueAt: overdueAt ?? deadlineAt, reason: 'past deadline with no explicitly linked reply landed before it' }
  }
  return { requestId: record.requestId, msgId: record.msgId, fromSessionId: record.fromSessionId, toSessionId: record.toSessionId, status: 'pending', replyObservation, closing: false, linkSource, replyMsgId, overdueAt, reason: undefined }
}

/** The outcome of deciding whether an outgoing message replies to an expectation. */
export type LinkDecision =
  | { readonly kind: 'explicit'; readonly requestId: string }
  | { readonly kind: 'inferred'; readonly requestId: string }
  | { readonly kind: 'none'; readonly reason: string }
  | { readonly kind: 'ambiguous'; readonly reason: string; readonly candidates: readonly string[] }
  | { readonly kind: 'invalid-explicit'; readonly requestId: string; readonly reason: string }

/**
 * Decide how an outgoing message relates to an expectation.
 *
 * The six constraints from plan §3.4 + §3.4.1 are all enforced here:
 * direction (the reply must go the opposite way), host identity (callers pass
 * the resolved ids, never the free-text `from`), explicit-wins (an explicit id
 * is never overridden by inference), and no degradation (an invalid explicit id
 * is an error, not a silent fall through to inference).
 * @param input - the caller's explicit id (if any), the open expectations, and the reply's real endpoints.
 * @returns the decision.
 */
export function linkDecision(input: {
  readonly explicitRequestId?: string
  readonly expectations: readonly ExpectationRecord[]
  readonly replyFromSessionId: string
  readonly replyToSessionId: string
  readonly now: number
}): LinkDecision {
  const eligible = input.expectations.filter(function(record) {
    // ⑦ direction: A→B requests are only answered by B→A messages.
    if (record.fromSessionId !== input.replyToSessionId || record.toSessionId !== input.replyFromSessionId) return false
    // A cancelled expectation accepts no link — inference must not revive it.
    if (record.cancelledAt != null) return false
    // Inference attaches only to a request with NO reply yet. A request that
    // already carries a link is no longer waiting, and letting it stay a candidate
    // made every later reply ambiguous — measured on the live host: one answered
    // request blocked inference for the next one (two candidates ⇒ no link).
    // Explicit links are unaffected: they may supersede an inferred candidate.
    return record.inferredReplyMsgId == null && record.explicitReplyMsgId == null
  })
  if (input.explicitRequestId !== undefined) {
    const explicit = input.expectations.find(function(record) { return record.requestId === input.explicitRequestId })
    if (explicit === undefined) {
      return { kind: 'invalid-explicit', requestId: input.explicitRequestId, reason: 'no expectation with this requestId exists' }
    }
    if (explicit.fromSessionId !== input.replyToSessionId || explicit.toSessionId !== input.replyFromSessionId) {
      // Naming someone else's request is worse than naming a nonexistent one:
      // it would attach a reply to a request it does not answer.
      return { kind: 'invalid-explicit', requestId: input.explicitRequestId, reason: 'this requestId belongs to a different session pair (direction check failed)' }
    }
    if (explicit.cancelledAt != null) {
      return { kind: 'invalid-explicit', requestId: input.explicitRequestId, reason: 'this expectation was cancelled' }
    }
    return { kind: 'explicit', requestId: explicit.requestId }
  }
  if (eligible.length === 0) return { kind: 'none', reason: 'no open expectation from this pair' }
  if (eligible.length > 1) {
    // Ambiguity is reported, never guessed: attaching a reply to the wrong request
    // is the exact failure the explicit field exists to avoid.
    return { kind: 'ambiguous', reason: 'several open expectations match this pair', candidates: eligible.map(function(r) { return r.requestId }) }
  }
  return { kind: 'inferred', requestId: eligible[0]!.requestId }
}

/**
 * Render one expectation for a receipt or the `s2s_expectations` listing.
 * The reply observation is always spelled out, and `inferred` is never printed
 * as a confirmed reply.
 * @param view - the computed view.
 * @returns printable lines.
 */
/**
 * The board half of an expectation, printed so "which answer counts" is explicit.
 *
 * Semantics, decided in issue #4: the LATEST board answer wins and the pointer
 * moves to it, but every earlier answer stays visible with its time — silently
 * keeping only the last one would hide the fact that a request was answered twice,
 * and silently switching to "first answer wins" would change behaviour nobody
 * asked to change.
 * @param record - the expectation row.
 * @returns printable lines; empty when no board answer is linked.
 */
export function describeBoardHistory(record: ExpectationRecord): readonly string[] {
  const post = record.boardReplyPostId
  if (post == null) return []
  const iso = (at: number | null | undefined): string => (at == null ? 'time unknown' : new Date(at).toISOString())
  const entries = record.linkHistory.filter(entry => entry.startsWith('board:'))
  const parsed = entries.map(entry => {
    const match = /^board:(.+)@(\d+)$/.exec(entry)
    return match === null ? entry : match[1] + ' at ' + iso(Number(match[2]))
  })
  const lines = ['board:       latest answer = ' + post + ' (recorded ' + iso(record.boardReplyAt) + ') — latest wins']
  if (parsed.length > 0) lines.push('board-history: ' + parsed.length + ' answer(s), oldest first — ' + parsed.join(' | '))
  return lines
}
export function describeExpectation(view: ExpectationView): readonly string[] {
  const lines: string[] = []
  lines.push('request:     ' + view.requestId + '  (msgId=' + view.msgId + ')')
  lines.push('pair:        ' + view.fromSessionId + ' → ' + view.toSessionId)
  lines.push('status:      ' + view.status + (view.reason === undefined ? '' : '  [' + view.reason + ']'))
  const observation = view.linkSource === 'inferred'
    ? 'inferred — a CANDIDATE reply; it does NOT close the wait and does NOT stop the timeout'
    : view.replyObservation
  lines.push('reply:       ' + observation + (view.replyMsgId === undefined ? '' : '  msgId=' + view.replyMsgId))
  if (view.overdueAt !== undefined) {
    lines.push('overdueAt:   ' + new Date(view.overdueAt).toISOString() + ' (kept even after a late reply)')
  }
  return lines
}

// ---------------------------------------------------------------------------
// C3 — overdue detection and the notification task (§3.7 / §3.7.1).
//
// Two crash windows make `notifiedAt` alone unusable: sending then dying before
// the marker re-notifies; marking then dying before the send notifies never.
// The fix is a persisted task whose lifecycle is "write pending -> send -> mark
// delivered", which can only ever repeat, never silently drop:
//
//   at-least-once, with a declared duplicate window (send .. mark)
//
// Nothing here may claim exactly-once, because the channel guarantees none.
// ---------------------------------------------------------------------------

/** Notification kind, carried in the delivered text so a reader can tell it apart. */
export const NOTIFICATION_KIND = 's2s-expect-overdue'

/**
 * Stable idempotency key for one request's notification.
 * Derived, not random: a replayed sweep must produce the same key.
 * @param requestId - the expectation's request id.
 */
export function notificationIdFor(requestId: string): string {
  return 'notif-' + requestId
}

/**
 * The deadline actually in force.
 * Prefers the materialized `deadlineAt`; otherwise derives from the **landing**
 * time (never the reconcile moment, §3.3.1), falling back to creation for a row
 * whose request has not landed (such a row is never judged overdue anyway).
 * @param record - the stored expectation.
 * @param deadlineMs - configured deadline length.
 */
export function deadlineFor(record: ExpectationRecord, deadlineMs: number): number {
  if (record.deadlineAt != null) return record.deadlineAt
  return (record.requestLandedAt ?? record.createdAt) + deadlineMs
}

/** Whether this expectation should become overdue now, and why/why not. */
export interface OverdueDecision {
  readonly due: boolean
  readonly reason: string
}

/**
 * Decide whether an overdue transition is due.
 *
 * Four exclusions, each with its own reason so a reader can tell "not yet" from
 * "never" — a bare boolean would collapse them (G9):
 * cancelled; already overdue; an explicit reply already landed (the wait closed);
 * and a request that never landed (the clock never started, §4 ruling 6).
 * An `inferred` reply is deliberately **not** an exclusion: it does not stop the
 * timeout (§3.3.2).
 * @param record - the stored expectation.
 * @param input - read-time facts and the configured deadline.
 */
export function overdueDecision(record: ExpectationRecord, input: {
  readonly now: number
  readonly deadlineMs: number
  readonly requestLanded: boolean
  /** `undefined` means "could not read" — treated as not landed (never as landed). */
  readonly explicitReplyLanded: boolean | undefined
}): OverdueDecision {
    if (record.cancelledAt != null) return { due: false, reason: 'cancelled' }
    if (record.overdueAt != null) return { due: false, reason: 'already-overdue' }
    // ★ A board answer closes the wait exactly like a landed explicit reply.
    //
    // This branch is here because it was MISSING: the read path
    // (`computeExpectationStatus`) was taught about `boardReplyPostId`, but the
    // sweep judge was not, so a request that had been answered on the board still
    // went overdue and sent a notice claiming "no explicitly linked reply landed".
    // Measured 2026-12-18: the request was closed at 15:23 and the notice fired at
    // 15:33. Fixing one and not the other is the failure mode this comment exists
    // to prevent; whoever adds the next closing source must add it in BOTH places.
    if (record.boardReplyPostId != null) {
      return { due: false, reason: 'board reply recorded — the wait closed' }
    }
    if (record.explicitReplyMsgId != null && input.explicitReplyLanded === true) {
    return { due: false, reason: 'explicit reply landed — the wait closed' }
  }
  if (!input.requestLanded) return { due: false, reason: 'request-not-landed (the clock has not started)' }
  const deadline = deadlineFor(record, input.deadlineMs)
  if (input.now < deadline) return { due: false, reason: 'before deadline (' + new Date(deadline).toISOString() + ')' }
  return { due: true, reason: 'past deadline with no explicitly linked reply landed before it' }
}

/**
 * The delivered text for one notification.
 * Says what happened, that it needs no action, and that a late explicit reply
 * still closes the wait — so the reader does not reply merely to stop a timer.
 * @param record - the expectation that went overdue.
 * @param deadline - the deadline that passed.
 */
export function notificationText(record: ExpectationRecord, deadline: number): string {
  return '[s2s-expect] requestId=' + record.requestId + ' (' + NOTIFICATION_KIND + ') — the request landed but no explicitly linked reply landed before the deadline '
    + new Date(deadline).toISOString() + '. The wait is now OVERDUE.\n'
    + 'This notice needs no action. A reply that arrives later still closes the request as replied(late), and the overdue moment is kept.\n'
    + 'Check with s2s_expectations(request_id=' + record.requestId + ').'
}

/** One persisted notification task, printable. */
export function describeNotificationLine(row: {
  readonly notificationId: string
  readonly requestId: string
  readonly state: 'pending' | 'delivered'
  readonly attempts: number
  readonly lastAttemptAt?: number | null | undefined
  readonly deliveredAt?: number | null | undefined
  readonly lastError?: string | null | undefined
}): string {
  const when = row.deliveredAt != null ? new Date(row.deliveredAt).toISOString() : (row.lastAttemptAt != null ? new Date(row.lastAttemptAt).toISOString() : 'never')
  return '  ' + row.notificationId + '  ' + row.state + '  attempts=' + row.attempts + '  last=' + when
    + (row.lastError == null ? '' : '  lastError=' + row.lastError)
}
