/**
 * The reply-return loop: a board post that names a request closes that request.
 *
 * Why this is allowed to close when nothing else was: the C4 audit measured that
 * an assistant answer cannot be attributed to one request (688 turns containing
 * inbound messages, only 14 were one-in-one-out), so `auto_return` was dropped.
 * A board post is a different kind of evidence — the answering session writes the
 * `requestId` itself into a durable artifact both sides can read. There is no
 * inference step to get wrong, which is exactly what makes closure defensible.
 *
 * These cases pin the three things that would silently break it:
 *   1. a board link closes the wait even though no reply message ever landed;
 *   2. a board answer that arrives after the deadline keeps `overdueAt`;
 *   3. an inferred candidate still does NOT close anything (the regression guard).
 */
import { describe, expect, it } from 'vitest'
import { computeExpectationStatus, EXPECTATION_DEADLINE_MS, overdueDecision, type ExpectationRecord } from '../src/expectations.ts'

function record(overrides: Partial<ExpectationRecord> = {}): ExpectationRecord {
  return {
    requestId: 'req-1',
    msgId: 'm-1',
    fromSessionId: 'session-a',
    toSessionId: 'session-b',
    createdAt: 1000,
    requestLandedAt: 1000,
    deadlineAt: 1000 + EXPECTATION_DEADLINE_MS,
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
    ...overrides,
  } as ExpectationRecord
}

describe('reply-return loop via the board', () => {
  it('closes the wait on a board post even though no reply message ever landed', () => {
    const view = computeExpectationStatus(record({ boardReplyPostId: 'post-1', boardReplyAt: 2000 }), {
      now: 3000,
      requestLanded: true,
      replyLanded: undefined,
    })
    expect(view.status).toBe('replied')
    expect(view.closing).toBe(true)
    expect(view.linkSource).toBe('board')
    expect(view.replyObservation).toBe('board')
    expect(view.replyMsgId).toBe('post-1')
  })

  it('keeps the overdue fact when the board answer arrives late', () => {
    const view = computeExpectationStatus(record({ boardReplyPostId: 'post-2', boardReplyAt: 9000, overdueAt: 5000 }), {
      now: 10_000,
      requestLanded: true,
      replyLanded: undefined,
    })
    expect(view.status).toBe('replied')
    expect(view.replyObservation).toBe('board(late)')
    expect(view.overdueAt).toBe(5000)
  })

  it('does not let an inferred candidate close anything (regression guard)', () => {
    const view = computeExpectationStatus(record({ inferredReplyMsgId: 'm-guess' }), {
      now: 3000,
      requestLanded: true,
      replyLanded: true,
    })
    expect(view.status).toBe('pending')
    expect(view.closing).toBe(false)
    expect(view.replyObservation).toBe('inferred')
  })

  it('keeps a cancelled request cancelled even if a board post names it', () => {
    const view = computeExpectationStatus(record({ boardReplyPostId: 'post-3', boardReplyAt: 2000, cancelledAt: 1500 }), {
      now: 3000,
      requestLanded: true,
      replyLanded: undefined,
    })
    expect(view.status).toBe('cancelled')
    expect(view.closing).toBe(false)
  })

  /**
   * The sweep judge must agree with the read path.
   *
   * Measured 2026-12-18: a request was answered on the board at 15:23 and still
   * produced an OVERDUE notice at 15:33, because `overdueDecision` only knew about
   * `explicitReplyMsgId`. The read view said `replied`; the timer said `overdue`.
   * Both cases below are needed: the first pins the fix, the second proves the
   * judge still fires when it should, so the fix cannot be "never due".
   */
  it('does not go overdue when the board answered the request', () => {
    const decision = overdueDecision(
      record({ boardReplyPostId: 'post-1', boardReplyAt: 2000 }),
      { now: 1000 + EXPECTATION_DEADLINE_MS + 60_000, deadlineMs: EXPECTATION_DEADLINE_MS, requestLanded: true, explicitReplyLanded: undefined },
    )
    expect(decision.due).toBe(false)
    expect(decision.reason).toContain('board reply recorded')
  })

  it('still goes overdue when nothing answered it (negative control)', () => {
    const decision = overdueDecision(
      record(),
      { now: 1000 + EXPECTATION_DEADLINE_MS + 60_000, deadlineMs: EXPECTATION_DEADLINE_MS, requestLanded: true, explicitReplyLanded: undefined },
    )
    expect(decision.due).toBe(true)
  })
})
