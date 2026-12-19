import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { missingAgentCapabilities, normalizeDeliveryMode, REQUIRED_AGENT_CAPABILITIES, S2S_DELIVERY_MODES, S2sBroker } from '../src/broker.ts'

function fakeAgent(status: string) {
  return { id: 's', status, followup: vi.fn(), inject: vi.fn() } as never
}

describe('s2s broker', () => {
  /**
   * ★ The default for a BUSY target changed deliberately (2026-11-27).
   *
   * The old rule injected whenever the target happened to be mid-turn, which
   * inferred the SENDER's intent from the TARGET's state. Measured over 7
   * sessions / 1019 deliveries that branch decided 443 of them (43.5%), and only
   * 5.6% of those were visible to the model within a second. A `queue` default
   * is the one hand-over with a wake and therefore with a delivery guarantee.
   * This case is the specification of that decision — changing it back must be
   * a deliberate edit here, not a silent regression.
   */
  it('defaults a busy target to a woken follow-up turn, injecting only on request', async () => {
    const ctx = new Context()
    const idle = fakeAgent('idle')
    const busy = fakeAgent('busy')
    const steering = fakeAgent('busy')
    ctx.provide('agents', {
      get: (id: unknown) => String(id) === 'idle'
        ? idle
        : String(id) === 'busy'
          ? busy
          : String(id) === 'steering'
            ? steering
            : undefined,
    } as never)
    await ctx.plugin(S2sBroker)
    const broker = ctx.get('s2sBroker') as S2sBroker

    // idle: a follow-up turn either way.
    expect(broker.deliver('idle', { from: 'alice', text: 'hi', msgId: 'm1' })).toEqual({ state: 'idle', via: 'followup' })
    expect((idle as any).followup).toHaveBeenCalledTimes(1)
    expect((idle as any).inject).not.toHaveBeenCalled()

    // busy + default: STILL a follow-up turn. This is the assertion that would
    // have failed under the old code, and the one that pins the new default.
    expect(broker.deliver('busy', { from: 'alice', text: 'hi', msgId: 'm2' })).toEqual({ state: 'busy', via: 'followup' })
    expect((busy as any).followup).toHaveBeenCalledTimes(1)
    expect((busy as any).inject).not.toHaveBeenCalled()

    // busy + explicit steer: the ONLY path that injects.
    expect(broker.deliver('steering', { from: 'alice', text: 'hi', msgId: 'm3', mode: 'steer' })).toEqual({ state: 'busy', via: 'inject' })
    expect((steering as any).inject).toHaveBeenCalledTimes(1)
    expect((steering as any).followup).not.toHaveBeenCalled()

    // absent: nothing handed over, so no `via` at all.
    expect(broker.deliver('ghost', { from: 'alice', text: 'hi', msgId: 'm4' })).toEqual({ state: 'absent' })
  })

  /**
   * ★ `pendingInbox` reports the TARGET's own waiting input, and its absence
   * must never be rendered as `0`.
   *
   * Why this criterion exists (measured 2026-11-29, gochat `1696f9ef`): a
   * `followup` lands in the target's `agent.inbox.nextTurn`, which is drained by
   * whatever turn the host starts next — and one turn does NOT consume one
   * message. Across 57 turns that session consumed 0, 1 or up to 9 messages
   * each, and one message queued at 12:22:20Z was still unconsumed nine minutes
   * later while a sibling queued a minute earlier had landed. So a receipt that
   * only promises "it runs after the current turn" states more than is known.
   *
   * Both sides are asserted on purpose: a readable inbox must yield real counts,
   * and an unreadable one must yield NO field at all (an absent count rendered
   * as `0` is the "0 means two things" defect this repo has fixed twice).
   */
  it('reports the target inbox depth, and omits it entirely when unreadable', async () => {
    const ctx = new Context()
    // Two messages already waiting, then this delivery makes three.
    const nextTurn: unknown[] = [{}, {}]
    const withInbox = {
      id: 's',
      status: 'busy',
      followup: vi.fn(function () { nextTurn.push({}) }),
      inject: vi.fn(),
      inbox: { get nextTurn() { return nextTurn }, get nextStep() { return [] } },
    } as never
    // A stub that exposes nothing: the older shape, and the shape of a test double.
    const withoutInbox = fakeAgent('busy')
    // A property that throws must degrade the same way, not crash the delivery.
    const hostile = {
      id: 's',
      status: 'busy',
      followup: vi.fn(),
      inject: vi.fn(),
      get inbox(): never { throw new Error('inbox unavailable') },
    } as never
    ctx.provide('agents', {
      get: (id: unknown) => String(id) === 'withinbox'
        ? withInbox
        : String(id) === 'noinbox'
          ? withoutInbox
          : String(id) === 'hostile' ? hostile : undefined,
    } as never)
    await ctx.plugin(S2sBroker)
    const broker = ctx.get('s2sBroker') as S2sBroker

    // Readable: the count is real, and it is read AFTER the hand-over (2 -> 3).
    expect(broker.deliver('withinbox', { from: 'alice', text: 'hi', msgId: 'm10' }))
      .toEqual({ state: 'busy', via: 'followup', pendingInbox: { nextTurn: 3, nextStep: 0 } })

    // Unreadable: the field is ABSENT — not zero, and not a thrown delivery.
    expect(broker.deliver('noinbox', { from: 'alice', text: 'hi', msgId: 'm11' }))
      .toEqual({ state: 'busy', via: 'followup' })
    expect(broker.deliver('hostile', { from: 'alice', text: 'hi', msgId: 'm12' }))
      .toEqual({ state: 'busy', via: 'followup' })
    expect((withoutInbox as any).followup).toHaveBeenCalledTimes(1)
    expect((hostile as any).followup).toHaveBeenCalledTimes(1)
  })

  /**
   * ★ `pendingFor` keeps "no live agent" apart from "0 pending".
   *
   * `s2s_status` renders this next to the durable mailbox count, and the whole
   * reason that line exists (2026-11-29) is that a session with two messages
   * genuinely queued still printed `mailbox = 0`. Collapsing "no agent to read"
   * into `{0,0}` would rebuild the same defect one level down.
   */
  it('★ pendingFor distinguishes no-live-agent, unreadable, and a real count', async () => {
    const ctx = new Context()
    const live = {
      id: 's',
      status: 'busy',
      followup: vi.fn(),
      inject: vi.fn(),
      inbox: { nextTurn: [{}, {}, {}], nextStep: [] },
    } as never
    const noInbox = { id: 's', status: 'idle', followup: vi.fn(), inject: vi.fn() } as never
    const hostile = {
      id: 's',
      status: 'busy',
      followup: vi.fn(),
      inject: vi.fn(),
      get inbox(): never { throw new Error('no inbox') },
    } as never
    ctx.provide('agents', {
      get: (id: unknown) => String(id) === 'live'
        ? live
        : String(id) === 'noinbox'
          ? noInbox
          : String(id) === 'hostile' ? hostile : undefined,
    } as never)
    await ctx.plugin(S2sBroker)
    const broker = ctx.get('s2sBroker') as S2sBroker

    // A real count.
    expect(broker.pendingFor('live')).toEqual({ live: true, pending: { nextTurn: 3, nextStep: 0 } })
    // Live but nothing readable: said so, and NOT reported as a count.
    expect(broker.pendingFor('noinbox')).toEqual({ live: true })
    expect(broker.pendingFor('hostile')).toEqual({ live: true })
    // No such live agent: distinct from both of the above.
    expect(broker.pendingFor('ghost')).toEqual({ live: false })
  })

  /**
   * ★ A reader must not have to know the registry's internal spelling (2026-12-04).
   *
   * The agent registry keys a session as `session-<uuid>` and `agents.get()` is
   * an exact lookup. `s2s_sessions` shows an 8-hex prefix, so callers naturally
   * pass that or the bare uuid — and `pendingFor` answered `{ live: false }` for
   * a session that was live and writing. `s2s_status` then printed
   * "no live agent, so there is no target inbox to read", which reads as a fact
   * about the target when it was only a fact about the looked-up string.
   *
   * Measured on gochat: the same session answered `no live agent` for
   * `1696f9ef-abd9-…` and `0 queued + 0 next-step` for `session-1696f9ef-abd9-…`.
   * That is the defect the inbox line exists to prevent, committed by the line.
   *
   * The negative half matters just as much: the fallback adds only the
   * `session-` prefix, so an id that matches neither spelling stays `{live:false}`
   * — a miss must not become a guess.
   */
  it('★ pendingFor reads a live session the caller spells without the `session-` prefix', async () => {
    const ctx = new Context()
    const live = {
      id: 'session-abc',
      status: 'busy',
      followup: vi.fn(),
      inject: vi.fn(),
      inbox: { nextTurn: [{}], nextStep: [] },
    } as never
    ctx.provide('agents', {
      get: (id: unknown) => String(id) === 'session-abc' ? live : undefined,
    } as never)
    await ctx.plugin(S2sBroker)
    const broker = ctx.get('s2sBroker') as S2sBroker

    // The registry's own spelling, and the caller's bare uuid, agree.
    expect(broker.pendingFor('session-abc')).toEqual({ live: true, pending: { nextTurn: 1, nextStep: 0 } })
    expect(broker.pendingFor('abc')).toEqual({ live: true, pending: { nextTurn: 1, nextStep: 0 } })
    // An id that matches neither is still "no live agent", NOT a guessed session.
    expect(broker.pendingFor('abc-other')).toEqual({ live: false })
  })

  /**
   * `steer` on an IDLE target must still use `followup`, not `inject`.
   *
   * The contract for `inject()` is "queue model-facing context for the next
   * pre-step WITHOUT waking the driver" — on an idle agent nothing wakes it, so
   * an injected message would sit pending indefinitely. Honouring the word
   * "steer" literally here would turn a request for speed into a lost message.
   */
  it('steer never injects into an idle target (inject does not wake it)', async () => {
    const ctx = new Context()
    const idle = fakeAgent('idle')
    ctx.provide('agents', { get: () => idle } as never)
    await ctx.plugin(S2sBroker)
    const broker = ctx.get('s2sBroker') as S2sBroker
    expect(broker.deliver('s', { from: 'a', text: 'x', msgId: 'm1', mode: 'steer' })).toEqual({ state: 'idle', via: 'followup' })
    expect((idle as any).inject).not.toHaveBeenCalled()
    expect((idle as any).followup).toHaveBeenCalledTimes(1)
  })

  /** `auto` is a compatibility alias for `steer`, and garbage is rejected. */
  it('normalizes mode spellings and rejects anything else', () => {
    expect(normalizeDeliveryMode(undefined)).toBe('queue')
    expect(normalizeDeliveryMode('queue')).toBe('queue')
    expect(normalizeDeliveryMode('steer')).toBe('steer')
    expect(normalizeDeliveryMode('auto')).toBe('steer')
    expect(normalizeDeliveryMode('inject')).toBeUndefined()
    expect(normalizeDeliveryMode('')).toBeUndefined()
    expect(S2S_DELIVERY_MODES).toEqual(['queue', 'steer'])
  })

  it('writes the msgId into the injected header so it survives into the log', async () => {
    // `source` is a constant ({kind:'dsh-s2s'}) with no id, so the header is the
    // only place the ledger can later find this delivery in the target's log.
    const ctx = new Context()
    const agent = fakeAgent('idle')
    ctx.provide('agents', { get: (id: unknown) => String(id) === 's' ? agent : undefined } as never)
    await ctx.plugin(S2sBroker)
    const broker = ctx.get('s2sBroker') as S2sBroker
    broker.deliver('s', { from: 'a', text: 'x', msgId: 'm-42' })
    const text = String((agent as any).followup.mock.calls[0][0].content[0].text)
    expect(text).toContain('msgId=m-42')
    // it must be on the header line, before the body
    expect(text.split('\n')[0]).toContain('msgId=m-42')
  })

  it('notes process-scoped history', async () => {
    const ctx = new Context()
    ctx.provide('agents', { get: (id: unknown) => String(id) === 's' ? fakeAgent('idle') : undefined } as never)
    await ctx.plugin(S2sBroker)
    const broker = ctx.get('s2sBroker') as S2sBroker
    broker.deliver('s', { from: 'alice', text: 'hello', msgId: 'm1' })
    const hist = broker.history('s')
    expect(hist).toHaveLength(1)
    expect(hist[0]!.text).toBe('hello')
  })

  it('formats replyTo and trims history beyond the internal limit', async () => {
    const ctx = new Context()
    const agent = fakeAgent('idle')
    ctx.provide('agents', { get: (id: unknown) => String(id) === 's' ? agent : undefined } as never)
    await ctx.plugin(S2sBroker)
    const broker = ctx.get('s2sBroker') as S2sBroker
    broker.deliver('s', { from: 'a', text: 'x', msgId: 'm1', replyTo: 'c-1' })
    const msg = (agent as any).followup.mock.calls[0][0]
    expect(String(msg.content[0].text)).toContain('replyTo=c-1')
    for (let i = 0; i < 210; i += 1) broker.deliver('s', { from: 'a', text: 't' + i, msgId: 'g' + i })
    expect(broker.history('s', { limit: 1000 })).toHaveLength(200)
  })

  it('accepts a safe session id', () => {
    expect(() => S2sBroker.assertSafeSessionId('sess-1')).not.toThrow()
  })

  // Session format v4 refuses `{ kind: 'plugin', … }` at write admission, which
  // aborts the whole turn. Losing this would make every s2s delivery fail.
  it('tags deliveries with a producer-owned source kind, never the retired wrapper', async () => {
    const ctx = new Context()
    const agent = fakeAgent('idle')
    ctx.provide('agents', { get: () => agent } as never)
    await ctx.plugin(S2sBroker)
    const broker = ctx.get('s2sBroker') as S2sBroker
    broker.deliver('s', { from: 'alice', text: 'hi', msgId: 'm1' })
    const source = (agent as any).followup.mock.calls[0][0].source as { kind: string; plugin?: string }
    expect(source.kind).not.toBe('plugin')
    expect(source.plugin).toBeUndefined()
    expect(source.kind).toBe('dsh-s2s')
  })
})
describe('agent capability contract (issue #2)', () => {
  /**
   * The delivery idiom (`followup`/`inject`/`status`) comes from
   * `@deepseek-ai/dsh-agent-loop`'s ReactLoopAgent, not from the `Agent` interface
   * of `@deepseek-ai/dsh-agent`. When a host exposes something else, the failure
   * used to surface as `TypeError: agent.followup is not a function` from inside
   * a property read — indistinguishable from a bug here. The contract turns that
   * into a named refusal.
   */
  it('names the missing members instead of assuming a shape', () => {
    expect(missingAgentCapabilities(undefined)).toEqual([...REQUIRED_AGENT_CAPABILITIES])
    expect(missingAgentCapabilities({ id: 's', status: 'idle' })).toEqual(['followup', 'inject'])
    expect(missingAgentCapabilities({ followup() {}, inject() {}, status: 'idle' })).toEqual([])
    // `inbox` is optional: delivery still works, only the count goes unreported.
    expect(missingAgentCapabilities({ followup() {}, inject() {}, status: 'idle' })).not.toContain('inbox')
  })

  it('refuses delivery with S2S_INCOMPATIBLE_AGENT when the loop members are absent', () => {
    const ctx = new Context()
    // A 0.3 `Agent` really is this thin: `id` only.
    ctx.provide('agents', { get: () => ({ id: 's' }) })
    const broker = new S2sBroker(ctx as never)
    expect(() => broker.deliver('s', { msgId: 'm-1', from: 'a', text: 'x' }))
      .toThrowError(/exposes no followup \/ inject \/ status/)
    try {
      broker.deliver('s', { msgId: 'm-2', from: 'a', text: 'x' })
    } catch (error) {
      expect((error as { code?: string }).code).toBe('S2S_INCOMPATIBLE_AGENT')
    }
  })
})