import { describe, expect, it } from 'vitest'
import {
  EXPECTATION_DEADLINE_MS,
  computeExpectationStatus,
  linkDecision,
  type ExpectationRecord,
} from '../src/expectations.ts'

/**
 * C2 acceptance (plan §3.3.2 / §3.4 / §3.4.1). The two axes are tested
 * separately because that separation is the whole point of the stage:
 *
 *   - **reply observation** is a fact (none / inferred / explicit / awaited / late)
 *   - **expectation lifecycle** is a state machine (pending / replied / overdue / cancelled)
 *
 * The counter-examples at the bottom are the ones the C0 review demanded: each
 * is written so that a plausible-looking but wrong implementation fails it.
 */

const T0 = 1_000_000

function expectation(overrides: Partial<ExpectationRecord> = {}): ExpectationRecord {
  return {
    requestId: 'req-1',
    msgId: 'm-1',
    fromSessionId: 'session-a',
    toSessionId: 'session-b',
    createdAt: T0,
    requestLandedAt: T0,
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

const landedNow = { now: T0 + 1000, requestLanded: true, replyLanded: undefined }
const pastDeadline = T0 + EXPECTATION_DEADLINE_MS + 1

describe('computeExpectationStatus', () => {
  it('is pending with no reply while the request landed and the deadline has not passed', () => {
    const view = computeExpectationStatus(expectation(), landedNow)
    expect(view.status).toBe('pending')
    expect(view.replyObservation).toBe('none')
    expect(view.closing).toBe(false)
  })

  it('never reports overdue for a request that has not landed', () => {
    // The clock starts at landing; blaming the peer for an unconfirmed delivery
    // would be a judgement about something we have not observed.
    const view = computeExpectationStatus(expectation(), { now: pastDeadline, requestLanded: false, replyLanded: undefined })
    expect(view.status).toBe('pending')
    expect(view.reason).toMatch(/request-not-landed/)
  })

  it('is overdue after the deadline with no explicitly landed reply', () => {
    const view = computeExpectationStatus(expectation(), { now: pastDeadline, requestLanded: true, replyLanded: undefined })
    expect(view.status).toBe('overdue')
    expect(view.overdueAt).toBe(T0 + EXPECTATION_DEADLINE_MS)
  })

  it('closes only when an explicit reply is confirmed landed', () => {
    const view = computeExpectationStatus(
      expectation({ explicitReplyMsgId: 'm-reply' }),
      { now: T0 + 1000, requestLanded: true, replyLanded: true },
    )
    expect(view.status).toBe('replied')
    expect(view.closing).toBe(true)
    expect(view.replyObservation).toBe('explicit')
  })

  it('does not close on an explicit link whose reply has not landed (P0 counter-example)', () => {
    // A→B request landed, B→A reply linked, but the reply is still queued or
    // ended in dead_letter: A never received it, so it must not read as replied.
    const view = computeExpectationStatus(
      expectation({ explicitReplyMsgId: 'm-reply' }),
      { now: T0 + 1000, requestLanded: true, replyLanded: false },
    )
    expect(view.status).toBe('pending')
    expect(view.closing).toBe(false)
    expect(view.replyObservation).toBe('explicit(awaiting-landing)')
  })

  it('reports an explicit reply as unknown when its landing cannot be read', () => {
    const view = computeExpectationStatus(
      expectation({ explicitReplyMsgId: 'm-reply' }),
      { now: T0 + 1000, requestLanded: true, replyLanded: undefined },
    )
    expect(view.status).toBe('pending')
    expect(view.closing).toBe(false)
    expect(view.replyObservation).toBe('unknown')
  })

  it('keeps an overdue moment and reports a late explicit reply as replied(late)', () => {
    const view = computeExpectationStatus(
      expectation({ explicitReplyMsgId: 'm-reply', overdueAt: T0 + EXPECTATION_DEADLINE_MS }),
      { now: T0 + EXPECTATION_DEADLINE_MS + 5000, requestLanded: true, replyLanded: true },
    )
    expect(view.status).toBe('replied')
    expect(view.replyObservation).toBe('explicit(late)')
    expect(view.overdueAt).toBe(T0 + EXPECTATION_DEADLINE_MS)
  })

  it('does not close on an inferred candidate, and lets it fall overdue (P0)', () => {
    // The review's counter-example: a single unrelated inbound message must not
    // let a genuinely unanswered request escape its timeout.
    const inferred = computeExpectationStatus(
      expectation({ inferredReplyMsgId: 'm-maybe' }),
      { now: T0 + 1000, requestLanded: true, replyLanded: true },
    )
    expect(inferred.status).toBe('pending')
    expect(inferred.closing).toBe(false)
    expect(inferred.replyObservation).toBe('inferred')

    const late = computeExpectationStatus(
      expectation({ inferredReplyMsgId: 'm-maybe' }),
      { now: pastDeadline, requestLanded: true, replyLanded: true },
    )
    expect(late.status).toBe('overdue')
    expect(late.replyObservation).toBe('inferred')
  })

  it('cancellation wins over a landed explicit reply and over overdue', () => {
    const view = computeExpectationStatus(
      expectation({ explicitReplyMsgId: 'm-reply', cancelledAt: T0 + 10 }),
      { now: pastDeadline, requestLanded: true, replyLanded: true },
    )
    expect(view.status).toBe('cancelled')
    expect(view.closing).toBe(false)
  })

  it('is a pure function: same facts, same answer, input untouched', () => {
    const record = expectation({ inferredReplyMsgId: 'm-maybe' })
    const before = JSON.stringify(record)
    const first = computeExpectationStatus(record, landedNow)
    const second = computeExpectationStatus(record, landedNow)
    expect(second).toEqual(first)
    expect(JSON.stringify(record)).toBe(before)
  })
})

describe('linkDecision', () => {
  const base = {
    replyFromSessionId: 'session-b',
    replyToSessionId: 'session-a',
    now: T0 + 1000,
  }

  it('accepts an explicit requestId aimed at the right pair', () => {
    const decision = linkDecision({ ...base, explicitRequestId: 'req-1', expectations: [expectation()] })
    expect(decision).toEqual({ kind: 'explicit', requestId: 'req-1' })
  })

  it('rejects an unknown explicit requestId instead of degrading to inference', () => {
    const decision = linkDecision({ ...base, explicitRequestId: 'req-nope', expectations: [expectation()] })
    expect(decision.kind).toBe('invalid-explicit')
  })

  it('rejects an explicit requestId that belongs to another pair', () => {
    const other = expectation({ requestId: 'req-other', fromSessionId: 'session-c', toSessionId: 'session-d' })
    const decision = linkDecision({ ...base, explicitRequestId: 'req-other', expectations: [other] })
    expect(decision.kind).toBe('invalid-explicit')
    expect((decision as { reason: string }).reason).toMatch(/direction/)
  })

  it('infers a single eligible open expectation', () => {
    const decision = linkDecision({ ...base, expectations: [expectation()] })
    expect(decision).toEqual({ kind: 'inferred', requestId: 'req-1' })
  })

  it('never guesses between several eligible expectations', () => {
    const second = expectation({ requestId: 'req-2', msgId: 'm-2' })
    const decision = linkDecision({ ...base, expectations: [expectation(), second] })
    expect(decision.kind).toBe('ambiguous')
    expect((decision as { candidates: readonly string[] }).candidates).toEqual(['req-1', 'req-2'])
  })

  it('does not link a message that travels the same direction as the request', () => {
    // The request was A→B; a message B→C is not a reply to it.
    const decision = linkDecision(
      { ...base, replyToSessionId: 'session-c', expectations: [expectation()] },
    )
    expect(decision.kind).toBe('none')
  })

  it('does not link to a cancelled expectation', () => {
    const decision = linkDecision({ ...base, expectations: [expectation({ cancelledAt: T0 })] })
    expect(decision.kind).toBe('none')
  })

  it('lets a later request be inferred even when an earlier one is already answered', () => {
    // Measured on the live host: the answered request stayed a candidate, so the
    // next reply saw two candidates and was refused as ambiguous — one answered
    // request silently blocked inference for every request after it.
    const answered = expectation({ requestId: 'req-old', msgId: 'm-old', explicitReplyMsgId: 'm-reply' })
    const fresh = expectation({ requestId: 'req-new', msgId: 'm-new' })
    const decision = linkDecision({ ...base, expectations: [answered, fresh] })
    expect(decision).toEqual({ kind: 'inferred', requestId: 'req-new' })
  })

  it('still lets an explicit link supersede an inferred candidate', () => {
    // The eligibility change must not block the explicit path: superseding an
    // inferred candidate is exactly what an explicit reply is for.
    const withCandidate = expectation({ inferredReplyMsgId: 'm-maybe' })
    const decision = linkDecision({ ...base, explicitRequestId: 'req-1', expectations: [withCandidate] })
    expect(decision).toEqual({ kind: 'explicit', requestId: 'req-1' })
  })
})