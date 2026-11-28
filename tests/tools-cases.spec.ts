import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { buildTools } from '../src/tools.ts'

type Tool = { name: string; execute: (args: any, exec: any) => Promise<{ text: string }> | { text: string } }

function makeTools(overrides: Record<string, any> = {}) {
  const broker = { deliver: vi.fn(() => ({ state: 'idle' as const, via: 'followup' as const })), history: vi.fn(() => [] as any[]), ...(overrides.broker ?? {}) }
  const discovery = {
    list: vi.fn(async () => [] as any[]),
    resolve: vi.fn(async () => ({ kind: 'ok', sessionId: 'sess-1', title: 'a', state: 'live-idle', workspaceDir: 'ws' }) as any),
    ...(overrides.discovery ?? {}),
  
    archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
    classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),}
  const lifecycle = { queueForDormant: vi.fn(async () => 'resumed' as const), queuedCount: vi.fn(async () => 0), ...(overrides.lifecycle ?? {}) }
  const budget = { check: vi.fn(), ...(overrides.budget ?? {}) }
  const schedule = {
    list: vi.fn(async () => [] as any[]),
    create: vi.fn(async (input: any) => ({ ...input, id: 'sched-1', nextAt: Date.now() + 1000, enabled: true, createdAt: Date.now(), everySeconds: input.everySeconds, atIso: input.atIso }) as any),
    cancel: vi.fn(async () => true),
    ...(overrides.schedule ?? {}),
  }
  // T11: `s2s_history` now reads a durable source, which needs a context to
  // reach `sessionQuery`. The default ctx mounts none, so the log source reports
  // itself unavailable rather than pretending to be empty.
  const ctx = overrides.ctx ?? (() => { const c = new Context(); c.logger.warn = vi.fn() as never; return c })()
  const defs = buildTools({ ctx, broker, discovery, lifecycle, budget, schedule } as any)
  const by = (n: string) => defs.find((d) => d.name === n) as unknown as Tool
  return { by, exec: { agent: { id: 'sess-a' } }, broker, discovery, lifecycle, budget, schedule, defs }
}

describe('s2s tools execution', () => {
  it('s2s_peers lists live only', async () => {
    const { by } = makeTools({ discovery: { list: vi.fn(async () => [
      { sessionId: 's1', title: 'a', state: 'live-idle', workspaceDir: 'ws' },
      { sessionId: 's2', title: 'b', state: 'dormant', workspaceDir: 'ws' },
    ]), 
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const out = await by('s2s_peers').execute({}, { agent: { id: 'x' } })
    expect(out.text).toContain('a')
    expect(out.text).not.toContain('b')
  })
  it('s2s_peers none', async () => {
    const { by } = makeTools()
    const out = await by('s2s_peers').execute({}, {})
    // The scope is now named, so an empty answer cannot be read as "none exist
    // anywhere" — that ambiguity is what caused the duplicate/retry pattern.
    expect(out.text).toContain('No live sessions in ')
    expect(out.text).toContain('[searched: ')
    expect(out.text).not.toContain('pass all:true')
  })
  it('s2s_sessions lists with lastActivity', async () => {
    const { by } = makeTools({ discovery: { list: vi.fn(async () => [
      { sessionId: 's1', title: '', state: 'live-busy', workspaceDir: 'ws', lastActivity: 1700000000000 },
    ]), 
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const out = await by('s2s_sessions').execute({ query: 'ws' }, {})
    expect(out.text).toContain('live-busy')
    expect(out.text).toContain('last=')
  })
  it('s2s_sessions empty', async () => {
    const { by } = makeTools()
    const out = await by('s2s_sessions').execute({}, {})
    expect(out.text).toContain('No sessions in ')
    expect(out.text).toContain('[searched: ')
  })
  it('s2s_peers defaults to the caller project only', async () => {
    const { by } = makeTools({ discovery: { list: vi.fn(async () => [
      { sessionId: 'sess-a', title: 'me', state: 'live-idle', workspaceDir: 'proj-a' },
      { sessionId: 's1', title: 'a', state: 'live-idle', workspaceDir: 'proj-a' },
      { sessionId: 's2', title: 'b', state: 'live-idle', workspaceDir: 'proj-b' },
    ]), 
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const out = await by('s2s_peers').execute({}, { agent: { id: 'sess-a' } })
    expect(out.text).toContain('a')
    expect(out.text).not.toContain('b')
  })
  it('s2s_peers all=true lists every project', async () => {
    const { by } = makeTools({ discovery: { list: vi.fn(async () => [
      { sessionId: 'sess-a', title: 'me', state: 'live-idle', workspaceDir: 'proj-a' },
      { sessionId: 's2', title: 'b', state: 'live-idle', workspaceDir: 'proj-b' },
    ]), 
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const out = await by('s2s_peers').execute({ all: true }, { agent: { id: 'sess-a' } })
    expect(out.text).toContain('b')
  })
  it('s2s_sessions scopes to the caller project and respects all + query', async () => {
    const { by } = makeTools({ discovery: { list: vi.fn(async () => [
      { sessionId: 'sess-a', title: 'me', state: 'live-idle', workspaceDir: 'proj-a' },
      { sessionId: 's1', title: 'alpha', state: 'dormant', workspaceDir: 'proj-a' },
      { sessionId: 's2', title: 'beta', state: 'dormant', workspaceDir: 'proj-b' },
    ]), 
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const scoped = await by('s2s_sessions').execute({ query: 'beta' }, { agent: { id: 'sess-a' } })
    // Named scope + an explicit hint. `No sessions found.` was the exact reading
    // that made a cross-project lookup look like an absence.
    expect(scoped.text).toContain('No sessions matching "beta" in the current project (proj-a)')
    expect(scoped.text).toContain('pass all:true to search every project')
    const all = await by('s2s_sessions').execute({ query: 'beta', all: true }, { agent: { id: 'sess-a' } })
    expect(all.text).toContain('beta')
  })
  it('s2s_message no args -> err', async () => {
    const { by } = makeTools()
    const out = await by('s2s_message').execute({ text: 'hi' }, { agent: { id: 'x' } })
    expect(out.text).toContain('Provide a name')
  })
  it('s2s_message not-found', async () => {
    const { by } = makeTools({ discovery: { resolve: vi.fn(async () => ({ kind: 'not-found', name: 'x', candidates: [] }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const out = await by('s2s_message').execute({ name: 'x', text: 'hi' }, { agent: { id: 'y' } })
    expect(out.text).toContain('No session named')
  })
  it('s2s_message ambiguous', async () => {
    const { by } = makeTools({ discovery: { resolve: vi.fn(async () => ({ kind: 'ambiguous', name: 'x', candidates: [{ sessionId: 's1', title: 'a', state: 'dormant', workspaceDir: 'ws' }] }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const out = await by('s2s_message').execute({ name: 'x', text: 'hi' }, { agent: { id: 'y' } })
    expect(out.text).toContain('Multiple sessions')
  })
  it('s2s_message live delivers via broker', async () => {
    const deliver = vi.fn(() => ({ state: 'busy' as const, via: 'followup' as const }))
    const { by } = makeTools({ broker: { deliver, history: vi.fn(() => []) } })
    const out = await by('s2s_message').execute({ name: 'a', text: 'hi' }, { agent: { id: 'y' } })
    expect(deliver).toHaveBeenCalledTimes(1)
    // T9: the broker handing the message to a live agent is *acceptance*, not
    // proof it reached the target's log. The line must say which, and name the
    // tool that can confirm the stronger claim.
    expect(out.text).toContain('Handed to')
    expect(out.text).toContain('NOT that it is in the target\'s log yet')
    expect(out.text).toContain('s2s_reconcile')
    expect(out.text).not.toContain('Delivered to')
  })
  it('s2s_message dormant resumes', async () => {
    const { by } = makeTools({ discovery: { resolve: vi.fn(async () => ({ kind: 'ok', sessionId: 's1', title: 'a', state: 'dormant', workspaceDir: 'ws' }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const { by: by2, lifecycle } = makeTools({ discovery: { resolve: vi.fn(async () => ({ kind: 'ok', sessionId: 's1', title: 'a', state: 'dormant', workspaceDir: 'ws' }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const out = await by2('s2s_message').execute({ name: 'a', text: 'hi' }, { agent: { id: 'y' } })
    expect(lifecycle.queueForDormant).toHaveBeenCalledTimes(1)
    expect(out.text).toContain('Woke')
  })
  it('s2s_message dormant queued', async () => {
    const { by } = makeTools({ discovery: { resolve: vi.fn(async () => ({ kind: 'ok', sessionId: 's1', title: 'a', state: 'dormant', workspaceDir: 'ws' }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),}, lifecycle: { queueForDormant: vi.fn(async () => 'queued' as const), queuedCount: vi.fn(async () => 2) } })
    const out = await by('s2s_message').execute({ name: 'a', text: 'hi' }, { agent: { id: 'y' } })
    expect(out.text).toContain('Queued')
  })
  it('★ s2s_message already-live race outcome must not say Woke (I1)', async () => {
    // Cross-review found this branch had NO test at all: deleting the whole arm
    // left the suite fully green, so the `s2s_message` half of the three-way
    // split was uncovered. It is reachable only through a race (the resolved
    // `state` snapshot goes stale across the record/budget awaits), which is
    // exactly why it is easy to lose: no integration path reproduces it, so the
    // branch needs a unit-level guard or it will silently rot back into "Woke".
    //
    // Both directions are asserted on purpose: "must not say Woke" alone is
    // satisfied by printing nothing useful, while "nothing has been delivered
    // yet" would be the opposite lie — the queue WAS handed over.
    const { by } = makeTools({ discovery: { resolve: vi.fn(async () => ({ kind: 'ok', sessionId: 's1', title: 'a', state: 'dormant', workspaceDir: 'ws' }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),},
      lifecycle: { queueForDormant: vi.fn(async () => 'already-live' as const), queuedCount: vi.fn(async () => 0) } })
    const out = await by('s2s_message').execute({ name: 'a', text: 'hi' }, { agent: { id: 'y' } })
    expect(out.text).not.toContain('Woke')
    expect(out.text).toContain('ALREADY live')
    expect(out.text).toContain('no resume was performed')
    expect(out.text).toContain('Handed the queued message(s)')
    // It must never claim the message is in the target log — that is what
    // s2s_reconcile is for, and the wording must keep pointing there.
    expect(out.text).not.toContain('Delivered')
    expect(out.text).toContain('s2s_reconcile')
  })
  it('s2s_resume unconfigured', async () => {
    const defs = buildTools({ broker: { deliver: vi.fn(), history: vi.fn() }, discovery: { list: vi.fn(), resolve: vi.fn(async () => ({ kind: 'ok', sessionId: 's1', title: 'a', state: 'dormant', workspaceDir: 'ws' }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} } as any)
    const tool = defs.find((d) => d.name === 's2s_resume') as unknown as Tool
    const out = await tool.execute({ name: 'a', text: 'hi' }, { agent: { id: 'y' } })
    expect(out.text).toContain('not configured')
  })
  it('s2s_resume dormant resumed', async () => {
    const { by } = makeTools({ discovery: { resolve: vi.fn(async () => ({ kind: 'ok', sessionId: 's1', title: 'a', state: 'dormant', workspaceDir: 'ws' }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const out = await by('s2s_resume').execute({ name: 'a', text: 'hi' }, { agent: { id: 'y' } })
    // T9: the wake hands the queue over; it must not claim the message is in the
    // target's log, which is the only sense of "delivered" this project accepts.
    expect(out.text).toContain('resumed and the queued message(s) were handed to it')
    expect(out.text).not.toContain('delivered')
  })
  it('s2s_resume already-live outcome does not claim a wake', async () => {
    // The `'already-live'` member exists because a live target needs no resume.
    // Its receipt must say so and must still report the handover.
    const { by } = makeTools({ discovery: { resolve: vi.fn(async () => ({ kind: 'ok', sessionId: 's1', title: 'a', state: 'dormant', workspaceDir: 'ws' }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),},
      lifecycle: { queueForDormant: vi.fn(async () => 'already-live' as const), queuedCount: vi.fn(async () => 0) } })
    const out = await by('s2s_resume').execute({ name: 'a', text: 'hi' }, { agent: { id: 'y' } })
    expect(out.text).not.toContain('resumed')
    expect(out.text).toContain('was already live')
    expect(out.text).toContain('resume was performed')
  })
  it('s2s_resume not-found', async () => {
    const { by } = makeTools({ discovery: { resolve: vi.fn(async () => ({ kind: 'not-found', name: 'x', candidates: [] }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    const out = await by('s2s_resume').execute({ name: 'x', text: 'hi' }, { agent: { id: 'y' } })
    expect(out.text).toContain('No session named')
  })
  it('s2s_resume unsafe id throws', async () => {
    const { by } = makeTools({ discovery: { resolve: vi.fn(async () => ({ kind: 'ok', sessionId: '../evil', title: 'a', state: 'dormant', workspaceDir: 'ws' }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} })
    await expect(by('s2s_resume').execute({ name: 'a', text: 'hi' }, { agent: { id: 'y' } })).rejects.toThrow(/unsafe/)
  })
  it('s2s_history err no args', async () => {
    const { by } = makeTools()
    const out = await by('s2s_history').execute({}, {})
    expect(out.text).toContain('Provide a name')
  })
  it('s2s_history records', async () => {
    const { by } = makeTools({ broker: { deliver: vi.fn(), history: vi.fn(() => [{ msgId: 'm-1', createdAt: 1700000000000, from: 'a', text: 't' }]) } })
    const out = await by('s2s_history').execute({ name: 'a' }, {})
    // The line carries the msgId when the source recorded one.
    expect(out.text).toContain('a msgId=m-1 -> t')
    // The source must be named: "memory" here, because the harness mounts no
    // ledger and no sessionQuery.
    expect(out.text).toContain('(memory)')
  })
  it('s2s_history empty still names every source it consulted', async () => {
    const { by } = makeTools()
    const out = await by('s2s_history').execute({ session_id: 's1' }, {})
    // T11: an empty result must not look like "no messages were ever sent" —
    // the provenance line says which sources answered and which were unavailable.
    expect(out.text).toContain('No messages found')
    expect(out.text).toContain('sources:')
    expect(out.text).toContain('ledger=UNAVAILABLE(not mounted)')
    expect(out.text).toContain('session-log=UNAVAILABLE')
    expect(out.text).toContain('memory=UNAVAILABLE')
  })
  it('s2s_schedule unconfigured', async () => {
    const defs = buildTools({ broker: { deliver: vi.fn(), history: vi.fn() }, discovery: { list: vi.fn(), resolve: vi.fn(async () => ({ kind: 'ok', sessionId: 's1', title: 'a', state: 'dormant', workspaceDir: 'ws' }) as any),
      archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
      classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),} } as any)
    const tool = defs.find((d) => d.name === 's2s_schedule') as unknown as Tool
    const out = await tool.execute({ action: 'list' }, { agent: { id: 'y' } })
    expect(out.text).toContain('not configured')
  })
  it('s2s_schedule list empty', async () => {
    const { by } = makeTools()
    const out = await by('s2s_schedule').execute({ action: 'list' }, {})
    expect(out.text).toBe('No scheduled jobs.')
  })
  it('s2s_schedule list jobs', async () => {
    const { by } = makeTools({ schedule: { list: vi.fn(async () => [{ id: 'j1', targetSessionId: 's1', text: 't', everySeconds: 600, enabled: true, nextAt: 1, createdAt: 1 }]), create: vi.fn(), cancel: vi.fn() } })
    const out = await by('s2s_schedule').execute({ action: 'list' }, {})
    expect(out.text).toContain('j1')
    expect(out.text).toContain('every 600s')
  })
  it('s2s_schedule create every', async () => {
    const { by } = makeTools()
    const out = await by('s2s_schedule').execute({ action: 'create', text: 'do it', every_seconds: 600 }, { agent: { id: 'sess-a' } })
    expect(out.text).toContain('Scheduled')
    expect(out.text).toContain('every 600s')
  })
  it('s2s_schedule create at_iso', async () => {
    const { by } = makeTools()
    const out = await by('s2s_schedule').execute({ action: 'create', text: 'do it', at_iso: new Date(Date.now() + 60000).toISOString(), session_id: 's2' }, {})
    expect(out.text).toContain('at ')
  })
  it('s2s_schedule cancel ok', async () => {
    const { by } = makeTools()
    const out = await by('s2s_schedule').execute({ action: 'cancel', job_id: 'j1' }, {})
    expect(out.text).toContain('Cancelled')
  })
  it('s2s_schedule cancel missing', async () => {
    const { by } = makeTools({ schedule: { list: vi.fn(), create: vi.fn(), cancel: vi.fn(async () => false) } })
    const out = await by('s2s_schedule').execute({ action: 'cancel', job_id: 'j1' }, {})
    expect(out.text).toContain('No job')
  })
  it('s2s_schedule bad action', async () => {
    const { by } = makeTools()
    const out = await by('s2s_schedule').execute({ action: 'bogus' }, {})
    expect(out.text).toContain('action must be')
  })
  it('s2s_schedule create no text', async () => {
    const { by } = makeTools()
    const out = await by('s2s_schedule').execute({ action: 'create' }, { agent: { id: 'x' } })
    expect(out.text).toContain('create needs a text')
  })
  it('s2s_schedule create no target', async () => {
    const { by } = makeTools()
    const out = await by('s2s_schedule').execute({ action: 'create', text: 'x' }, {})
    expect(out.text).toContain('create needs a session_id')
  })
  it('s2s_schedule cancel no job_id', async () => {
    const { by } = makeTools()
    const out = await by('s2s_schedule').execute({ action: 'cancel' }, {})
    expect(out.text).toContain('cancel needs a job_id')
  })
})
// A real session id is the full `session-<uuid>` string. Every consumer of the
// canonical form (agent registry lookup, mailbox path, resume) needs exactly
// that, so the tools must never rewrite it — but the SHORT display form has to
// drop the `session-` container prefix first. Slicing the raw id showed
// `session-` for every titled session, which is what this pins down.
describe('s2s short-id display', () => {
  const FULL = 'session-094e7104-7a6b-4c92-90e8-fa4c9767d61f'

  it('s2s_sessions shows the uuid prefix, not the "session-" container', async () => {
    const { by } = makeTools({
      discovery: { list: vi.fn(async () => [{ sessionId: FULL, title: 's2s test', state: 'live-busy', workspaceDir: '/w' }]), 
        archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
        classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),},
    })
    const out = await by('s2s_sessions').execute({}, {})
    expect(out.text).toContain('[094e7104]')
    expect(out.text).not.toContain('[session-]')
  })

  it('s2s_peers shows the uuid prefix too', async () => {
    const { by } = makeTools({
      discovery: { list: vi.fn(async () => [{ sessionId: FULL, title: 's2s test', state: 'live-idle', workspaceDir: '/w' }]), 
        archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
        classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')),},
    })
    const out = await by('s2s_peers').execute({}, {})
    expect(out.text).toContain('[094e7104]')
  })

  it('candidate lists in a not-found reply use the uuid prefix', async () => {
    const { by } = makeTools({
      discovery: { resolve: vi.fn(async () => ({
        kind: 'not-found', name: 'nope',
        candidates: [{ sessionId: FULL, title: 'x', state: 'dormant', workspaceDir: '/w' }],
      })),
        archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
        classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')) },
    })
    const out = await by('s2s_message').execute({ name: 'nope', text: 't' }, { agent: { id: 'me' } })
    expect(out.text).toContain('[094e7104]')
    expect(out.text).not.toContain('[session-]')
  })

  it('the id handed to the broker stays the full canonical form', async () => {
    const deliver = vi.fn(() => 'idle' as const)
    const { by } = makeTools({
      broker: { deliver, history: vi.fn(() => []) },
      discovery: { resolve: vi.fn(async () => ({ kind: 'ok', sessionId: FULL, title: 's2s test', state: 'live-idle', workspaceDir: '/w' })),
        archivedFilterState: vi.fn(() => ({ state: 'available', ids: [] as string[] })),
      targetPolicyVerdict: vi.fn(() => undefined),
        classifyTarget: vi.fn((id: string, origin?: string) => (origin === 'subagent' ? 'subagent' : origin !== undefined ? 'unknown' : 'eligible')) },
    })
    await by('s2s_message').execute({ name: 's2s test', text: 'hi' }, { agent: { id: 'me' } })
    expect(deliver).toHaveBeenCalledWith(FULL, expect.objectContaining({ text: 'hi' }))
  })

  it('s2s_schedule shows the uuid prefix for its target', async () => {
    const { by } = makeTools({
      schedule: { list: vi.fn(async () => [{ id: 'j1', targetSessionId: FULL, enabled: true, atIso: '2026-01-01T00:00:00Z' }]) },
    })
    const out = await by('s2s_schedule').execute({ action: 'list' }, {})
    expect(out.text).toContain('[094e7104]')
  })
})
