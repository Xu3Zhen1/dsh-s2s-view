/**
 * C1 — activity observation: did the target finish a turn **after** our message
 * landed?
 *
 * This module answers exactly one question and refuses the neighbouring ones:
 *
 *   - it is **not** a consumption verdict. "A turn ended after the message
 *     arrived" does not prove that turn processed the message: the target may
 *     have been busy with an unrelated task and finished it afterwards. Plan
 *     §3.2.1 keeps `landed` / activity / consumption / reply as four separate
 *     facts for this reason.
 *   - it is **not** a reply verdict. A turn ending says nothing about whether a
 *     linked reply came back (a later plan stage handles that, and no delivery
 *     state machine may impersonate an answer).
 *
 * That is why the state is `acted` and the "nothing seen" state is
 * `not_observed` rather than `stalled`: not having observed a turn end is not
 * evidence that the target is stuck.
 *
 * `acted` is internally the fact `turnEndedAfterLanding`. Only framing leaves
 * this module — `seq` and `type` — so no message text can reach a model through
 * it (I3 keeps the log read-only; this keeps the projection silent).
 *
 * @module dsh-s2s/activity
 */

/** Only the turn boundary counts as "the target finished something". */
export const TURN_END_EVENT_TYPE = 'turn/end'

/**
 * The observation. Deliberately not a boolean: `unknown` is a third answer, and
 * collapsing it into `not_observed` would turn "could not look" into "nothing
 * happened" (plan §3.3).
 */
export type ActivityObservation =
  | {
      readonly state: 'acted'
      /** Landing sequence number this observation is anchored to. */
      readonly landedSeq: number
      /** The first turn end strictly after `landedSeq`. */
      readonly turnEndSeq: number
    }
  | {
      readonly state: 'not_observed'
      readonly landedSeq: number
    }
  | {
      readonly state: 'unknown'
      readonly reason: string
    }

/** The one read this stage uses: the host's replay-validating session reader. */
export interface SessionQueryLike {
  readSession?(id: string): Promise<unknown>
}

/** One event's framing, after payloads are dropped. */
interface Framing {
  readonly seq: number
  readonly type: string
}

/**
 * Reduce a log to framing, or say why it cannot be trusted.
 * @param events - the decoded event array from `sessionQuery.readSession`.
 * @returns framing in ascending seq order, or a reason string.
 */
function reduceFraming(events: readonly unknown[]): readonly Framing[] | string {
  const out: Framing[] = []
  for (let i = 0; i < events.length; i++) {
    const event = events[i] as { seq?: unknown; type?: unknown } | undefined
    if (event === null || typeof event !== 'object') return 'malformed-event (not an object)'
    if (typeof event.type !== 'string') return 'malformed-event (type is not a string)'
    // A missing seq is NOT defaulted to the array index: an observation anchored
    // to a fabricated sequence number would be unfalsifiable later.
    if (typeof event.seq !== 'number' || !Number.isFinite(event.seq)) return 'malformed-event (seq is not a finite number)'
    out.push({ seq: event.seq, type: event.type })
  }
  return out
}

/**
 * Observe activity purely — no I/O, no mutation of the caller's array.
 * @param events - decoded event log in ascending seq order.
 * @param landedSeq - the landing sequence number from the ledger row, or null/undefined when absent.
 * @returns the observation.
 */
export function observeActivity(
  events: readonly unknown[],
  landedSeq: number | null | undefined,
): ActivityObservation {
  if (typeof landedSeq !== 'number' || !Number.isFinite(landedSeq)) {
    return { state: 'unknown', reason: 'missing-landed-seq (the row has no landing anchor)' }
  }
  if (!Array.isArray(events)) {
    return { state: 'unknown', reason: 'no-event-log (sessionQuery returned no events)' }
  }
  const framing = reduceFraming(events)
  if (typeof framing === 'string') {
    return { state: 'unknown', reason: framing }
  }
  for (const event of framing) {
    if (event.seq > landedSeq && event.type === TURN_END_EVENT_TYPE) {
      return { state: 'acted', landedSeq: landedSeq, turnEndSeq: event.seq }
    }
  }
  return { state: 'not_observed', landedSeq: landedSeq }
}

/**
 * Read a target's log and observe activity.
 *
 * A read failure is `unknown`, never `not_observed`: an unreadable log is a
 * measurement failure, and reporting it as "no activity" is the exact false
 * negative this stage must not produce.
 * @param query - the host's session query service, when present.
 * @param sessionId - resolved target session id.
 * @param landedSeq - landing anchor from the ledger row.
 * @returns the observation, with failure reasons carrying no message content.
 */
export async function readActivity(
  query: SessionQueryLike | undefined,
  sessionId: string,
  landedSeq: number | null | undefined,
): Promise<ActivityObservation> {
  if (query === undefined || typeof query.readSession !== 'function') {
    return { state: 'unknown', reason: 'session-query-unavailable (no readSession on this host composition)' }
  }
  let record: unknown
  try {
    record = await query.readSession(sessionId)
  } catch (error) {
    // Reason text comes from the error, never from log content.
    return { state: 'unknown', reason: 'log-unreadable (' + String(error instanceof Error ? error.message : error) + ')' }
  }
  if (record === undefined || record === null) {
    return { state: 'unknown', reason: 'no-session-record (sessionQuery returned nothing)' }
  }
  const events = (record as { events?: unknown }).events
  if (!Array.isArray(events)) {
    return { state: 'unknown', reason: 'no-event-log (record carries no events array)' }
  }
  return observeActivity(events, landedSeq)
}

/** One printable line. `acted` is shown with its anchor so it can be re-checked. */
export function describeActivity(observation: ActivityObservation): string {
  switch (observation.state) {
    case 'acted':
      return 'activity:    acted (turn ended after landing: landedSeq='
        + observation.landedSeq + ' → turnEndSeq=' + observation.turnEndSeq
        + ') — this is NOT a consumption verdict'
    case 'not_observed':
      return 'activity:    not_observed (no turn/end after landedSeq='
        + observation.landedSeq + ') — NOT "stalled": nothing was seen, not nothing happened'
    case 'unknown':
      return 'activity:    unknown(' + observation.reason + ') — NOT "no activity"'
  }
}

/** The slice of the ledger this stage reads: rows only, never a write. */
export interface ActivityLedgerLike {
  readonly isOpen: boolean
  query(q: { sessionId?: string }): Promise<ReadonlyArray<{
    readonly msgId: string
    readonly status: string
    readonly landedSeq?: number | null | undefined
    readonly resolvedSessionId?: string | null | undefined
  }>>
}

/**
 * Build the `s2s_status` lines for one named session.
 *
 * Anchors on the **latest landed** outbound row: without a landing sequence
 * number there is nothing to observe after, so "no tracked landed message" is
 * reported as `unknown` — not as `not_observed`, which would read as "we looked
 * and nothing happened".
 * @param input - ledger, query service and the caller's session id.
 * @returns printable lines, always including an explicit consumption line.
 */
export async function describeSessionActivity(input: {
  readonly ledger: ActivityLedgerLike | undefined
  readonly query: SessionQueryLike | undefined
  readonly sessionId: string
}): Promise<readonly string[]> {
  const { ledger, query, sessionId } = input
  if (ledger === undefined) {
    return ['activity:    unknown(no-ledger-on-this-composition) — NOT "no activity"']
  }
  if (!ledger.isOpen) {
    return ['activity:    unknown(ledger-not-open) — NOT "no activity"']
  }
  let rows: Awaited<ReturnType<ActivityLedgerLike['query']>>
  try {
    rows = await ledger.query({ sessionId: sessionId })
  } catch (error) {
    return ['activity:    unknown(ledger-unreadable: ' + String(error instanceof Error ? error.message : error) + ')']
  }
  let anchor: (typeof rows)[number] | undefined
  for (const row of rows) {
    if (row.status === 'landed' && typeof row.landedSeq === 'number' && Number.isFinite(row.landedSeq)) anchor = row
  }
  if (anchor === undefined) {
    return ['activity:    unknown(no-landed-message) — nothing is tracked as landed for this session, so there is no anchor to observe after; this is NOT "not acted"']
  }
  const observation = await readActivity(query, anchor.resolvedSessionId ?? sessionId, anchor.landedSeq)
  return [
    'delivery:    landed  msgId=' + anchor.msgId + '  landedSeq=' + String(anchor.landedSeq),
    describeActivity(observation),
    'consumption: unknown(consumption-unobservable) — no reliable consumption evidence exists on this host, and activity must not stand in for it (§3.2.1)',
  ]
}