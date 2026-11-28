import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { normalizeDeliveryMode, S2S_DELIVERY_MODES, S2sBroker } from '../src/broker.ts'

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

