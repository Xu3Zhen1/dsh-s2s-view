import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply as toolsApply } from '../src/tools.ts'

describe('s2s tools', () => {
  it('registers the 9-tool family and disposes on teardown', async () => {
    const ctx = new Context()
    const registered: Array<{ name: string }> = []
    let disposer: () => void = () => {}
    ctx.provide('tools', { register: (d: { name: string }) => { registered.push(d); disposer = vi.fn(); return disposer } } as never)
    ctx.provide('s2sBroker', { deliver: vi.fn(), history: vi.fn(() => []) } as never)
    ctx.provide('s2sDiscovery', { list: async () => [], resolve: async () => ({ kind: 'not-found', name: 'x', candidates: [] }) } as never)
    await ctx.plugin(toolsApply)
    // Both test files assert the registered tool-name list, but they cover
    // DIFFERENT plugin sets: this one mounts only `toolsApply` (so no
    // `s2s_digest`), while `tests/composition.spec.ts` mounts the full set
    // including `digestPlugin`. A tool added to `tools.ts` must therefore be
    // added to BOTH lists; a tool that another plugin provides belongs only in
    // the file that mount that plugin. (Getting this wrong in the "both must
    // move together" direction is the cheaper mistake — a red test — but it
    // teaches the wrong rule for the next tool that is not ours.)
    //
    // The stub discovery above deliberately lacks `resolveLatestOf`: registration
    // must not depend on any service METHOD existing, only on the service being
    // present. That is why `s2s_latest` still registers here.
    expect(registered.map(t => t.name)).toEqual(['s2s_peers', 's2s_sessions', 's2s_latest', 's2s_message', 's2s_resume', 's2s_status', 's2s_reconcile', 's2s_history', 's2s_schedule'])
    await ctx.fiber.dispose()
    expect(disposer).toHaveBeenCalled()
  })

  /**
   * ★ `s2s_status` must read the RESOLVED id, not the caller's shorthand
   * (2026-12-04).
   *
   * `s2s_sessions` prints an 8-hex prefix, so that is what a caller types. The
   * agent registry keys sessions as `session-<uuid>` and `agents.get()` is an
   * exact lookup, so handing the shorthand to `pendingFor` answered
   * `{ live: false }` for a live session — and the tool rendered
   * "no live agent, so there is no target inbox to read", i.e. a lookup miss
   * reported as a fact about the target.
   *
   * This case pins the wiring rather than the broker: `pendingFor` must be
   * CALLED WITH the id resolution returned. Drop the `readId` normalisation and
   * this goes red on the recorded argument, independently of what the broker
   * would answer.
   */
  it('★ s2s_status hands the RESOLVED session id to the inbox read', async () => {
    const ctx = new Context()
    const tools: Array<{ name: string; execute: (a: object, e: object) => Promise<{ text: string }> }> = []
    const seen: string[] = []
    ctx.provide('tools', { register: (d: never) => { tools.push(d); return () => {} } } as never)
    ctx.provide('s2sDiscovery', {
      list: async () => [],
      // The caller typed the short form; resolution knows the full one.
      resolve: async () => ({ kind: 'ok', sessionId: 'session-abc', state: 'live-busy', workspaceDir: 'w', matchedBy: 'id', targetClass: 'ok' }),
    } as never)
    ctx.provide('s2sBroker', {
      pendingFor: (id: string) => { seen.push(id); return { live: true, pending: { nextTurn: 2, nextStep: 0 } } },
      history: () => [],
    } as never)
    // `s2s_status` reaches for several lifecycle methods (target-policy check,
    // resume reports, mailbox depth). A Proxy keeps this case about the id
    // wiring instead of about how many collaborators that one tool happens to
    // touch today — a stub listing them by hand breaks on every unrelated edit.
    const lifecycleStub = new Proxy({} as Record<string, unknown>, {
      get: function(_target, prop) {
        if (prop === 'queuedCount') return async () => 0
        if (prop === 'resumeReports_') return () => []
        if (prop === 'resumeReport') return () => undefined
        return () => {}
      },
    })
    ctx.provide('s2sLifecycle', lifecycleStub as never)
    await ctx.plugin(toolsApply)
    const status = tools.find(t => t.name === 's2s_status')!

    const out = await status.execute({ session_id: 'abc' }, { agent: undefined })
    // Not a guess: the exact id the resolver produced.
    expect(seen).toEqual(['session-abc'])
    // And the line reports a REAL count, not the "no live agent" collapse.
    expect(out.text).toContain('inbox: abc = 2 queued turn(s) + 0 next-step item(s)')
  })
})

