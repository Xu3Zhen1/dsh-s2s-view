/**
 * Quiet watch: detect "it stopped working and never replied" instead of
 * "a turn ended" or "N minutes passed".
 *
 * ★ Why this shape (decided 2026-12-19): a reply is an external act a model can
 * forget, so any design that needs it to remember is a probability, not a
 * guarantee. Two cheaper detectors were rejected with data:
 *   - a single `turn/end` says one turn finished; the target may run more turns
 *     and reply at the end — false alarm is structural;
 *   - a fixed deadline fires while the target is still busy (measured turn
 *     length: median 121s, p90 675s, max 21942s, against a 600s deadline).
 * "No activity for a while and no open turn" fires only once the target has
 * actually stopped, and it can be CANCELLED the moment a reply is linked.
 *
 * ★ What this module deliberately does NOT claim: quiet is not "did not process".
 * The target may have been interrupted, crashed, or done the work and forgotten.
 * The only observable fact is "it stopped and no reply was linked", and every
 * string here says exactly that.
 *
 * ★ It reads the session log LIVE. The `sessions` table is not a usable source:
 * it is registered in the domain but nothing in this repository ever writes it
 * (checked 2026-12-19 — definition and registration only), so a projection read
 * would silently see an empty table and never fire.
 * @module dsh-s2s/quiet-watch
 */

import type { ExpectationRecord } from './expectations.ts'

/** How long a target must be silent before the watch concludes anything. */
export const DEFAULT_QUIET_WINDOW_MS = 120_000

/** The notification id for a request's quiet notice — stable, so replays dedupe. */
export function quietNotificationId(requestId: string): string {
  return 'quiet:' + requestId
}

/** What the target's log says right now. */
export interface QuietFacts {
  /** Epoch ms of the newest event in the target's log, if readable. */
  readonly lastEventAt: number | undefined
  /** True when the newest event is mid-turn (the target is working). */
  readonly openTurn: boolean
  /** Whether the request itself is confirmed landed in the target's log. */
  readonly requestLanded: boolean
  /** Whether an explicit reply is linked AND confirmed landed. */
  readonly explicitReplyLanded: boolean
  /** Whether a board post already answers this request. */
  readonly boardAnswered: boolean
  /** Epoch ms to judge against. */
  readonly now: number
  /** Silence threshold. */
  readonly quietMs: number
}

/** The decision for one expectation under watch. */
export type QuietDecision =
  | { readonly acting: false; readonly reason: 'cancelled' | 'replied' | 'request-not-landed' | 'still-working' | 'too-soon' | 'unreadable' | 'already-notified' }
  | { readonly acting: true; readonly reason: 'quiet-without-reply' }

/**
 * Judge one expectation.
 *
 * ★ Order matters and is the specification: a reply (explicit or board) cancels
 * the watch BEFORE any silence test, so a target that replied and then went quiet
 * can never produce a notice. An `inferred` candidate is not a reply (I1) — it is
 * not even an input here.
 * @param record - the expectation row.
 * @param facts - what the target's log says.
 * @returns whether to act, and why.
 */
export function quietWatchDecision(record: ExpectationRecord, facts: QuietFacts): QuietDecision {
  if (record.cancelledAt != null) return { acting: false, reason: 'cancelled' }
  // Cancelling the watch on a reply is the whole point of "撤销观察": a replied
  // request must never be reported as unanswered, whatever the silence looks like.
  if (record.boardReplyPostId != null || facts.boardAnswered) return { acting: false, reason: 'replied' }
  if (record.explicitReplyMsgId != null && facts.explicitReplyLanded) return { acting: false, reason: 'replied' }
  // The clock starts at landing; judging a request the target never received would
  // blame the peer for our own delivery problem.
  if (!facts.requestLanded) return { acting: false, reason: 'request-not-landed' }
  if (facts.openTurn) return { acting: false, reason: 'still-working' }
  // An unreadable log is "not observed", never "silent": firing here would turn a
  // host shape change into a stream of false notices.
  if (facts.lastEventAt === undefined) return { acting: false, reason: 'unreadable' }
  if (facts.now - facts.lastEventAt < facts.quietMs) return { acting: false, reason: 'too-soon' }
  return { acting: true, reason: 'quiet-without-reply' }
}

/**
 * The one notice this watch may send.
 *
 * Wording is a hard constraint (I1): it reports the silence and the missing link,
 * and explicitly refuses the two readings it cannot support — that the target
 * processed the request, or that it failed to.
 * @param record - the expectation.
 * @param facts - the facts that produced the decision.
 * @returns the message body.
 */
export function quietNotificationText(record: ExpectationRecord, facts: QuietFacts): string {
  return '[s2s-quiet] requestId=' + record.requestId + ' — the target session stopped working '
    + Math.round((facts.now - (facts.lastEventAt ?? facts.now)) / 1000) + 's ago and NO reply is linked.\n'
    + 'What this does NOT mean: it does not mean the request was ignored, and it does not mean it was processed — '
    + 'the target may have been interrupted, may have crashed, or may have finished the work and forgotten to answer.\n'
    + 'The only fact observed is: no activity since ' + new Date(facts.lastEventAt ?? facts.now).toISOString()
    + ', and no reply linked to this request.\n'
    + 'This notice is sent once. A reply that arrives later still links and shows as replied(late); '
    + 'check with s2s_expectations(request_id=' + record.requestId + ').'
}

/** Structural event types that mean "mid-turn" — mirroring the digest's own set. */
const OPEN_TURN_EVENT_TYPES = new Set([
  'turn/start',
  'step/start',
  'step/end',
  'assistant/chunk',
  'request/header',
])

/**
 * Pull the event list out of whatever `sessionQuery.readSession` returned.
 *
 * Defensive on purpose: host versions expose `{events}` / `{log}` /
 * `{data:{events}}`, and an unrecognised shape must degrade to "no events"
 * (which the decision reads as `unreadable`, never as silence) rather than throw.
 *
 * ★ `entries` is deliberately NOT accepted. That is `history.ts`'s `LogRead`
 * shape — s2s deliveries this plugin made — and counting them as session events
 * measured our own traffic instead of the target's activity. Caught by
 * expectations-timer.spec: its fake reader returns `{entries}`, and the watch
 * then treated those stale timestamps as a silent target and fired.
 * @param snapshot - whatever the reader returned.
 * @returns the events, or an empty array.
 */
export function eventsOf(snapshot: unknown): readonly unknown[] {
  if (Array.isArray(snapshot)) return snapshot
  if (snapshot === null || typeof snapshot !== 'object') return []
  const view = snapshot as Record<string, unknown>
  for (const key of ['events', 'log'] as const) {
    const value = view[key]
    if (Array.isArray(value)) return value
  }
  const data = view.data
  if (data !== null && typeof data === 'object') {
    const inner = (data as Record<string, unknown>).events
    if (Array.isArray(inner)) return inner
  }
  return []
}

/** Epoch ms of one event, from whichever field the host uses. */
function eventTime(event: unknown): number | undefined {
  if (event === null || typeof event !== 'object') return undefined
  const view = event as Record<string, unknown>
  for (const key of ['at', 'ts', 'time', 'createdAt'] as const) {
    const value = view[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

/**
 * Derive the two facts the watch needs from the raw events.
 * @param events - the target's events, oldest first.
 * @returns the newest timestamp and whether the newest event is mid-turn.
 */
export function deriveQuietFacts(events: readonly unknown[]): { lastEventAt: number | undefined; openTurn: boolean } {
  let lastEventAt: number | undefined
  for (const event of events) {
    const at = eventTime(event)
    if (at !== undefined && (lastEventAt === undefined || at > lastEventAt)) lastEventAt = at
  }
  const tail = events.length === 0 ? undefined : events[events.length - 1]
  const tailType = tail !== null && typeof tail === 'object' ? (tail as Record<string, unknown>).type : undefined
  const openTurn = typeof tailType === 'string' && OPEN_TURN_EVENT_TYPES.has(tailType)
  return { lastEventAt, openTurn }
}
