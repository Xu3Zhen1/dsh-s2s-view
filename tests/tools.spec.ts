import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as toolsApply } from '../src/tools.ts'

describe('s2s tools', () => {
  it('registers the 13-tool family and disposes on teardown', async () => {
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
    expect(registered.map(t => t.name)).toEqual(['s2s_peers', 's2s_sessions', 's2s_latest', 's2s_message', 's2s_resume', 's2s_status', 's2s_expectations', 's2s_reconcile', 's2s_history', 's2s_schedule', 's2s_inbox', 's2s_board', 's2s_batch'])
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

  /**
   * ★ A message to a CONTINUED session must reach its successor (2026-12-04).
   *
   * The measured failure: B was continued into B1, B stayed addressable and went
   * dormant, and nothing in host lineage or in the title pointed at B1. A send to
   * "B" therefore queued on a session that will never run again — and the
   * receipt said the agent had accepted it.
   *
   * This case pins the WIRING (that the follow actually changes the delivery
   * target and the receipt), not the record reader, which `continuation.spec.ts`
   * covers on its own.
   */
  it('★ s2s_message follows a dormant target\'s recorded successor', async () => {
    const home = mkdtempSync(join(tmpdir(), 's2s-home-'))
    const dir = join(home, 'memory', 'auto-continue-done.d')
    mkdirSync(dir, { recursive: true })
    const SOURCE = '8427f425-24e2-49c9-822c-4c97552c5271'
    const SUCCESSOR = 'session-c86bbc92-e555-4e7e-af95-c7e647c4ea1d'
    writeFileSync(
      join(dir, createHash('sha256').update(SOURCE).digest('hex') + '.json'),
      JSON.stringify({ from: SOURCE, to: SUCCESSOR, successorFormat: 'raw', status: 'done', at: 1796368125513 }),
    )
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const ctx = new Context()
      const tools: Array<{ name: string; execute: (a: object, e: object) => Promise<{ text: string }> }> = []
      const deliveredTo: string[] = []
      ctx.provide('tools', { register: (d: never) => { tools.push(d); return () => {} } } as never)
      ctx.provide('s2sDiscovery', {
        resolve: async (name: string, id?: string) => {
          const which = id === SUCCESSOR ? SUCCESSOR : 'session-' + SOURCE
          return {
            kind: 'ok',
            sessionId: which,
            state: which === SUCCESSOR ? 'live-busy' : 'dormant',
            workspaceDir: 'w',
            matchedBy: 'id',
            targetClass: 'ok',
            title: which === SUCCESSOR ? 'B1' : 'B',
          }
        },
        targetPolicyVerdict: () => undefined,
        list: async () => [],
      } as never)
      ctx.provide('s2sBroker', {
        deliver: (id: string) => { deliveredTo.push(id); return { state: 'busy', via: 'followup' } },
        pendingFor: () => ({ live: true, pending: { nextTurn: 0, nextStep: 0 } }),
        history: () => [],
      } as never)
      ctx.provide('s2sLifecycle', new Proxy({} as Record<string, unknown>, {
        get: function(_t, prop) {
          if (prop === 'queuedCount') return async () => 0
          return () => {}
        },
      }) as never)
      await ctx.plugin(toolsApply)
      const message = tools.find(t => t.name === 's2s_message')!

      const out = await message.execute({ name: 'B', text: 'ping' }, { agent: { id: 'caller' } })
      // Delivered to the session that actually runs, not the one that was named.
      expect(deliveredTo).toEqual([SUCCESSOR])
      // And the receipt says so, so the sender is not left believing B heard it.
      expect(out.text).toContain('was continued into')
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  /**
   * ★ Chained continuations: the "A1" half of the question (2026-12-04).
   *
   * A session can be continued more than once (`A -> A1 -> A2`), and this
   * machine really has such a chain in its records
   * (`c21f78fe -> 6d331a1a -> 9cfa085c`). One hop would stop at A1 and deliver
   * to a session that is itself already retired — the exact silent failure the
   * whole feature exists to remove, one level down.
   *
   * The chain is followed to the end, and the receipt names EVERY hop, so the
   * sender can see the path their message took rather than just the endpoint.
   */
  it('★ s2s_message follows a CHAIN of continuations, not just one hop', async () => {
    const home = mkdtempSync(join(tmpdir(), 's2s-home-'))
    const dir = join(home, 'memory', 'auto-continue-done.d')
    mkdirSync(dir, { recursive: true })
    const A = 'c21f78fe-829d-43f2-a6fa-322ab8863ad3'
    const A1 = 'session-6d331a1a-35d0-4818-8f65-61cef49d66c5'
    const A2 = 'session-9cfa085c-4244-41ba-abcd-168c43c01da1'
    const put = (from: string, to: string): void => {
      writeFileSync(
        join(dir, createHash('sha256').update(from).digest('hex') + '.json'),
        JSON.stringify({ from, to, successorFormat: 'raw', status: 'done', at: 1796368000000 }),
      )
    }
    put(A, A1)
    put('6d331a1a-35d0-4818-8f65-61cef49d66c5', A2)
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const ctx = new Context()
      const tools: Array<{ name: string; execute: (a: object, e: object) => Promise<{ text: string }> }> = []
      const deliveredTo: string[] = []
      ctx.provide('tools', { register: (d: never) => { tools.push(d); return () => {} } } as never)
      ctx.provide('s2sDiscovery', {
        resolve: async (name: string, id?: string) => {
          const byName: Record<string, string> = { A: 'session-' + A }
          const target = id ?? byName[name]
          const known: Record<string, { state: string, title: string }> = {
            ['session-' + A]: { state: 'dormant', title: 'A' },
            [A1]: { state: 'dormant', title: 'A1' },
            [A2]: { state: 'live-busy', title: 'A2' },
          }
          const hit = target === undefined ? undefined : known[target]
          if (hit === undefined) return { kind: 'not-found', name: '', candidates: [], reason: 'anchor-not-found' }
          return { kind: 'ok', sessionId: target, state: hit.state, workspaceDir: 'w', matchedBy: 'id', targetClass: 'ok', title: hit.title }
        },
        targetPolicyVerdict: () => undefined,
        list: async () => [],
      } as never)
      ctx.provide('s2sBroker', {
        deliver: (id: string) => { deliveredTo.push(id); return { state: 'busy', via: 'followup' } },
        pendingFor: () => ({ live: true, pending: { nextTurn: 0, nextStep: 0 } }),
        history: () => [],
      } as never)
      ctx.provide('s2sLifecycle', new Proxy({} as Record<string, unknown>, {
        get: function(_t, prop) { if (prop === 'queuedCount') return async () => 0; return () => {} },
      }) as never)
      await ctx.plugin(toolsApply)
      const message = tools.find(t => t.name === 's2s_message')!

      const out = await message.execute({ name: 'A', text: 'ping' }, { agent: { id: 'caller' } })
      // A -> A1 -> A2: the end of the chain, not the first successor.
      expect(deliveredTo).toEqual([A2])
      // Both hops are named, so the sender can audit the path.
      expect(out.text).toContain('A1')
      expect(out.text).toContain('A2')
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  /**
   * ★ `s2s_resume` must follow too (2026-12-05).
   *
   * The first version of the follow lived only in `s2s_message`, so waking a
   * session that had already been replaced brought the RETIRED one back to life
   * and left two live branches on the same work. That is worse than queueing:
   * the dead branch starts spending tokens again.
   */
  it('★ s2s_resume wakes the successor of a continued session, not the retired one', async () => {
    const home = mkdtempSync(join(tmpdir(), 's2s-home-'))
    const dir = join(home, 'memory', 'auto-continue-done.d')
    mkdirSync(dir, { recursive: true })
    const SRC = 'aaaaaaaa-1111-4111-8111-111111111111'
    const NEXT = 'session-bbbbbbbb-2222-4222-8222-222222222222'
    writeFileSync(
      join(dir, createHash('sha256').update(SRC).digest('hex') + '.json'),
      JSON.stringify({ from: SRC, to: NEXT, successorFormat: 'raw', status: 'done', at: 1 }),
    )
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const ctx = new Context()
      const tools: Array<{ name: string; execute: (a: object, e: object) => Promise<{ text: string }> }> = []
      const woken: string[] = []
      ctx.provide('tools', { register: (d: never) => { tools.push(d); return () => {} } } as never)
      ctx.provide('s2sDiscovery', {
        resolve: async (name: string, id?: string) => {
          const target = id ?? (name === 'B' ? 'session-' + SRC : undefined)
          if (target === undefined) return { kind: 'not-found', name: '', candidates: [], reason: 'anchor-not-found' }
          return {
            kind: 'ok',
            sessionId: target,
            state: target === NEXT ? 'live-idle' : 'dormant',
            workspaceDir: 'w',
            matchedBy: 'id',
            targetClass: 'ok',
            title: target === NEXT ? 'B1' : 'B',
          }
        },
        targetPolicyVerdict: () => undefined,
        list: async () => [],
      } as never)
      ctx.provide('s2sBroker', {
        deliver: () => ({ state: 'idle', via: 'followup' }),
        pendingFor: () => ({ live: true, pending: { nextTurn: 0, nextStep: 0 } }),
        history: () => [],
      } as never)
      ctx.provide('s2sLifecycle', new Proxy({} as Record<string, unknown>, {
        get: function(_t, prop) {
          if (prop === 'queuedCount') return async () => 0
          // `s2s_resume` reaches the lifecycle to actually wake the target.
          if (prop === 'queueForDormant') {
            return async (entry: { sessionId: string }) => { woken.push(entry.sessionId); return 'already-live' }
          }
          return () => {}
        },
      }) as never)
      await ctx.plugin(toolsApply)
      const resume = tools.find(t => t.name === 's2s_resume')!

      const out = await resume.execute({ name: 'B', text: 'wake' }, { agent: { id: 'caller' } })
      // The session that runs now, not the one that was replaced.
      expect(woken).toEqual([NEXT])
      expect(out.text).toContain('was continued into')
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  /**
   * ★ Following must not smuggle a self-send past the guard (2026-12-05).
   *
   * The walk runs BEFORE `isSelfTarget`, on purpose — but that means the guard
   * has to be looking at the FOLLOWED target. A record that points at the
   * caller (`B was continued into A`) must be refused exactly as a direct
   * self-send would be, not delivered to itself.
   */
  it('★ a continuation that points back at the caller is refused, not delivered', async () => {
    const home = mkdtempSync(join(tmpdir(), 's2s-home-'))
    const dir = join(home, 'memory', 'auto-continue-done.d')
    mkdirSync(dir, { recursive: true })
    const B = 'cccccccc-3333-4333-8333-333333333333'
    const CALLER = 'session-dddddddd-4444-4444-8444-444444444444'
    writeFileSync(
      join(dir, createHash('sha256').update(B).digest('hex') + '.json'),
      JSON.stringify({ from: B, to: CALLER, successorFormat: 'raw', status: 'done', at: 1 }),
    )
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const ctx = new Context()
      const tools: Array<{ name: string; execute: (a: object, e: object) => Promise<{ text: string }> }> = []
      const deliveredTo: string[] = []
      ctx.provide('tools', { register: (d: never) => { tools.push(d); return () => {} } } as never)
      ctx.provide('s2sDiscovery', {
        resolve: async (name: string, id?: string) => {
          const target = id ?? (name === 'B' ? 'session-' + B : undefined)
          if (target === undefined) return { kind: 'not-found', name: '', candidates: [], reason: 'anchor-not-found' }
          return { kind: 'ok', sessionId: target, state: 'dormant', workspaceDir: 'w', matchedBy: 'id', targetClass: 'ok', title: target }
        },
        targetPolicyVerdict: () => undefined,
        list: async () => [],
      } as never)
      ctx.provide('s2sBroker', {
        deliver: (id: string) => { deliveredTo.push(id); return { state: 'idle', via: 'followup' } },
        pendingFor: () => ({ live: true, pending: { nextTurn: 0, nextStep: 0 } }),
        history: () => [],
      } as never)
      ctx.provide('s2sLifecycle', new Proxy({} as Record<string, unknown>, {
        get: function(_t, prop) { if (prop === 'queuedCount') return async () => 0; return () => {} },
      }) as never)
      await ctx.plugin(toolsApply)
      const message = tools.find(t => t.name === 's2s_message')!

      // The tool renders the refusal as a receipt rather than throwing (the T29
      // code is on the approved render list), so assert on the text AND on the
      // fact that nothing was handed over.
      const out = await message.execute({ name: 'B', text: 'ping' }, { agent: { id: CALLER } })
      expect(out.text).toContain('S2S_SELF_TARGET')
      expect(deliveredTo).toEqual([])
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  /**
   * ★ Hitting the hop cap must be SAID, not silently treated as the end (2026-12-05).
   *
   * A chain longer than the cap stops while the target is still dormant. A
   * receipt that just names the last session read as "this is the newest there
   * is", which is a completeness claim the code cannot support.
   */
  it('★ a chain longer than the cap reports the truncation instead of implying the end', async () => {
    const home = mkdtempSync(join(tmpdir(), 's2s-home-'))
    const dir = join(home, 'memory', 'auto-continue-done.d')
    mkdirSync(dir, { recursive: true })
    const ids = Array.from({ length: 11 }, (_v, i) => 'e' + String(i).padStart(7, '0') + '-5555-4555-8555-555555555555')
    for (let i = 0; i < ids.length - 1; i++) {
      writeFileSync(
        join(dir, createHash('sha256').update(ids[i]!).digest('hex') + '.json'),
        JSON.stringify({ from: ids[i], to: 'session-' + ids[i + 1], status: 'done' }),
      )
    }
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const ctx = new Context()
      const tools: Array<{ name: string; execute: (a: object, e: object) => Promise<{ text: string }> }> = []
      ctx.provide('tools', { register: (d: never) => { tools.push(d); return () => {} } } as never)
      ctx.provide('s2sDiscovery', {
        resolve: async (name: string, id?: string) => {
          const target = id ?? (name === 'A' ? 'session-' + ids[0] : undefined)
          if (target === undefined) return { kind: 'not-found', name: '', candidates: [], reason: 'anchor-not-found' }
          // EVERY member stays dormant: that is what makes the cap reachable.
          return { kind: 'ok', sessionId: target, state: 'dormant', workspaceDir: 'w', matchedBy: 'id', targetClass: 'ok', title: target }
        },
        targetPolicyVerdict: () => undefined,
        list: async () => [],
      } as never)
      ctx.provide('s2sBroker', {
        deliver: () => ({ state: 'absent' }),
        pendingFor: () => ({ live: false }),
        history: () => [],
      } as never)
      ctx.provide('s2sLifecycle', new Proxy({} as Record<string, unknown>, {
        get: function(_t, prop) {
          if (prop === 'queuedCount') return async () => 0
          if (prop === 'queueForDormant') return async () => 'queued'
          return () => {}
        },
      }) as never)
      await ctx.plugin(toolsApply)
      const message = tools.find(t => t.name === 's2s_message')!

      const out = await message.execute({ name: 'A', text: 'ping' }, { agent: { id: 'caller' } })
      expect(out.text).toContain('stopped after 8 continuation hops')
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      rmSync(home, { recursive: true, force: true })
    }
  })
})

