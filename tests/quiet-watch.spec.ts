/**
 * The quiet watch's rules, pinned (see src/quiet-watch.ts for why this shape was
 * chosen over `turn/end` and over a shorter fixed deadline).
 *
 * Two things must be tested separately or the rule is not readable:
 *   - a NEGATIVE control (target still working / reply linked ⇒ silence is NOT
 *     reported), otherwise "never fires" would pass every positive case;
 *   - the ORDER: a reply cancels the watch before the silence test, so a target
 *     that answered and then went quiet cannot be reported as unanswered.
 */
import { describe, expect, it } from 'vitest'
import type { ExpectationRecord } from '../src/expectations.ts'
import {
  deriveQuietFacts,
  eventsOf,
  quietNotificationId,
  quietNotificationText,
  quietWatchDecision,
  type QuietFacts,
} from '../src/quiet-watch.ts'

const NOW = 10_000_000
const QUIET = 120_000

function record(overrides: Partial<ExpectationRecord> = {}): ExpectationRecord {
  return {
    requestId: 'req-1',
    msgId: 'm-1',
    fromSessionId: 'a',
    toSessionId: 'b',
    createdAt: 1,
    requestLandedAt: 2,
    deadlineAt: NOW + 1,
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

function facts(overrides: Partial<QuietFacts> = {}): QuietFacts {
  return {
    lastEventAt: NOW - QUIET - 1, // silent for longer than the window
    openTurn: false,
    requestLanded: true,
    explicitReplyLanded: false,
    boardAnswered: false,
    now: NOW,
    quietMs: QUIET,
    ...overrides,
  }
}

describe('quiet watch (the "forgot to reply" detector)', () => {
  it('fires when the target stopped working and no reply is linked', () => {
    const decision = quietWatchDecision(record(), facts())
    expect(decision).toEqual({ acting: true, reason: 'quiet-without-reply' })
  })

  it('does not fire while the target is still working (negative control)', () => {
    expect(quietWatchDecision(record(), facts({ openTurn: true }))).toEqual({ acting: false, reason: 'still-working' })
    expect(quietWatchDecision(record(), facts({ lastEventAt: NOW - 1000 }))).toEqual({ acting: false, reason: 'too-soon' })
  })

  it('cancels on a reply BEFORE looking at silence', () => {
    // Board answer: cancels even though the log has been silent for a long time.
    expect(quietWatchDecision(record({ boardReplyPostId: 'post-1' }), facts())).toEqual({ acting: false, reason: 'replied' })
    // Explicit reply only counts once it is confirmed landed (I1) …
    expect(quietWatchDecision(record({ explicitReplyMsgId: 'm-2' }), facts({ explicitReplyLanded: true }))).toEqual({ acting: false, reason: 'replied' })
    // … and an explicit link that has NOT landed is not yet a reply.
    expect(quietWatchDecision(record({ explicitReplyMsgId: 'm-2' }), facts({ explicitReplyLanded: false }))).toEqual({ acting: true, reason: 'quiet-without-reply' })
    // An inferred candidate is not a reply at all, so it cannot cancel anything.
    expect(quietWatchDecision(record({ inferredReplyMsgId: 'm-guess' }), facts())).toEqual({ acting: true, reason: 'quiet-without-reply' })
  })

  it('never judges a request that has not landed', () => {
    expect(quietWatchDecision(record(), facts({ requestLanded: false }))).toEqual({ acting: false, reason: 'request-not-landed' })
  })

  it('treats an unreadable log as "not observed", never as silence', () => {
    expect(quietWatchDecision(record(), facts({ lastEventAt: undefined }))).toEqual({ acting: false, reason: 'unreadable' })
  })

  it('respects cancellation', () => {
    expect(quietWatchDecision(record({ cancelledAt: 5 }), facts())).toEqual({ acting: false, reason: 'cancelled' })
  })

  it('derives silence and open-turn from the log tail', () => {
    expect(deriveQuietFacts([{ at: NOW - 5000, type: 'turn/start' }])).toEqual({ lastEventAt: NOW - 5000, openTurn: true })
    expect(deriveQuietFacts([{ at: NOW - 5000, type: 'turn/start' }, { at: NOW - 1000, type: 'turn/end' }]))
      .toEqual({ lastEventAt: NOW - 1000, openTurn: false })
    expect(deriveQuietFacts([])).toEqual({ lastEventAt: undefined, openTurn: false })
    // Unknown shape degrades to "no events", not to a throw.
    expect(eventsOf({ nothing: true })).toEqual([])
    expect(eventsOf({ events: [{ at: 1, type: 'turn/end' }] })).toHaveLength(1)
  })

  it('says only what it observed, and says it once', () => {
    const text = quietNotificationText(record(), facts())
    expect(text).toContain('NO reply is linked')
    expect(text).toContain('does not mean the request was ignored')
    expect(text).toContain('may have finished the work and forgotten')
    expect(text).toContain('sent once')
    expect(text).not.toContain('did not process')
    expect(quietNotificationId('req-1')).toBe('quiet:req-1')
  })
})