import { describe, expect, it } from 'vitest'
import {
  describeActivity,
  observeActivity,
  readActivity,
  type ActivityObservation,
  type SessionQueryLike,
} from '../src/activity.ts'

/**
 * C1 acceptance (plan §3.8). Each case is one row of the reviewer's table:
 *
 *   C1-01 landed then turn/end            → acted
 *   C1-02 turn/end before landing         → not_observed
 *   C1-03 landed, nothing ended after     → not_observed
 *   C1-04 no usable landedSeq             → unknown
 *   C1-05 unreadable log / replay failure → unknown + reason
 *   C1-06 unrelated task ends after       → acted, but never consumption
 *   C1-07 same log twice                  → same answer, no delivery mutation
 *
 * The point of separating `not_observed` from `unknown` is that "did not look"
 * and "looked and saw nothing" are different facts; a stage that merges them
 * produces the false negative the plan forbids.
 */

function event(seq: number, type: string) {
  return { seq, type, time: seq * 10 }
}

function queryReturning(record: unknown): SessionQueryLike {
  return { readSession: async () => record }
}

const wellFormedLog = [event(1, 'turn/start'), event(2, 'tool/call'), event(3, 'turn/end')]

describe('observeActivity', () => {
  it('C1-01 acts when a turn ends after the landing', () => {
    const observation = observeActivity(wellFormedLog, 1)
    expect(observation).toEqual<ActivityObservation>({
      state: 'acted',
      landedSeq: 1,
      turnEndSeq: 3,
    })
  })

  it('C1-02 does not act on a turn end that happened before the landing', () => {
    // The only turn/end is seq 3; the message landed at 3, so nothing ended AFTER it.
    const observation = observeActivity([event(1, 'turn/start'), event(3, 'turn/end')], 3)
    expect(observation).toEqual<ActivityObservation>({ state: 'not_observed', landedSeq: 3 })
  })

  it('C1-03 reports not_observed when nothing has ended yet', () => {
    const observation = observeActivity([event(1, 'turn/start'), event(2, 'tool/call')], 1)
    expect(observation).toEqual<ActivityObservation>({ state: 'not_observed', landedSeq: 1 })
  })

  it('C1-04 reports unknown when the row has no landing anchor', () => {
    for (const missing of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const observation = observeActivity(wellFormedLog, missing as number | null | undefined)
      expect(observation.state).toBe('unknown')
      expect((observation as { reason: string }).reason).toMatch(/missing-landed-seq/)
    }
  })

  it('C1-05 reports unknown, not not_observed, when the log cannot be read', async () => {
    const unreadable = await readActivity(
      { readSession: async () => { throw new Error('replay validation failed') } },
      'session-x',
      1,
    )
    expect(unreadable.state).toBe('unknown')
    expect((unreadable as { reason: string }).reason).toMatch(/log-unreadable/)
    expect((unreadable as { reason: string }).reason).toMatch(/replay validation failed/)

    const absent = await readActivity(undefined, 'session-x', 1)
    expect(absent.state).toBe('unknown')
    expect((absent as { reason: string }).reason).toMatch(/session-query-unavailable/)

    const noEvents = await readActivity(queryReturning({ version: 4 }), 'session-x', 1)
    expect(noEvents.state).toBe('unknown')
    expect((noEvents as { reason: string }).reason).toMatch(/no-event-log/)

    const malformed = await readActivity(queryReturning({ events: [event(1, 'turn/end'), { seq: 2, type: 7 }] }), 'session-x', 0)
    expect(malformed.state).toBe('unknown')
    expect((malformed as { reason: string }).reason).toMatch(/malformed-event/)
  })

  it('C1-06 acts on an unrelated task ending, and never claims consumption', () => {
    // The target was busy with something else and finished that task after our
    // message arrived. The activity fact is real; the consumption fact is not.
    const observation = observeActivity([event(1, 'turn/start'), event(9, 'turn/end')], 5)
    expect(observation).toEqual<ActivityObservation>({ state: 'acted', landedSeq: 5, turnEndSeq: 9 })

    const rendered = describeActivity(observation).toLowerCase()
    for (const forbidden of ['consumed', 'consumption confirmed', 'replied', 'delivered']) {
      expect(rendered).not.toContain(forbidden)
    }
    expect(rendered).toContain('not a consumption verdict')
  })

  it('C1-07 answers identically twice and never mutates the input log', () => {
    const log = [event(1, 'turn/start'), event(4, 'turn/end'), event(6, 'turn/start')]
    const before = JSON.stringify(log)
    const first = observeActivity(log, 2)
    const second = observeActivity(log, 2)
    expect(second).toEqual(first)
    expect(JSON.stringify(log)).toBe(before)
  })

  it('does not treat a session-level end as a turn boundary', () => {
    // `session/end-seed` closes a seeded child, not a turn: counting it would
    // report activity for a target that never finished a turn.
    const observation = observeActivity([event(1, 'turn/start'), event(2, 'session/end-seed')], 0)
    expect(observation).toEqual<ActivityObservation>({ state: 'not_observed', landedSeq: 0 })
  })

  it('reads through sessionQuery.readSession and keeps payloads out of the answer', async () => {
    const record = {
      events: [
        { seq: 1, type: 'turn/start', content: 'secret user text' },
        { seq: 2, type: 'turn/end', content: 'secret assistant text' },
      ],
    }
    const observation = await readActivity(queryReturning(record), 'session-x', 1)
    expect(observation).toEqual<ActivityObservation>({ state: 'acted', landedSeq: 1, turnEndSeq: 2 })
    expect(JSON.stringify(observation)).not.toContain('secret')
  })
})