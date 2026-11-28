/**
 * The discovery surface must not answer an unstated question.
 *
 * Two silent filters used to sit between the caller and the truth:
 *   1. the default scope is ONE workspace directory (exact match), and an empty
 *      result printed `No sessions found.` with nothing saying so;
 *   2. archived / subagent rows were dropped by policy with no count.
 *
 * Measured consequence (2026-11-27): an agent looking for a session in another
 * project got `No sessions found.`, repeated the identical query once, then
 * blind-guessed `all:true` — four round trips for one lookup. The duplicate
 * call is the tell: an empty answer that does not state its scope invites a
 * retry, because 'there are none' and 'I did not look there' read the same.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { buildTools } from '../src/tools.ts'

type Tool = { name: string; execute: (args: any, exec: any) => Promise<{ text: string }> | { text: string } }

function makeTools(rows: any[], filterState: any = { state: 'available', ids: [] as string[] }) {
  const ctx = new Context()
  ctx.logger.warn = vi.fn() as never
  const broker = { deliver: vi.fn(() => ({ state: 'idle', via: 'followup' })), history: vi.fn(() => [] as any[]) }
  const discovery = {
    list: vi.fn(async () => rows),
    resolve: vi.fn(async () => ({ kind: 'ok', sessionId: 'sess-a', title: 'me', state: 'live-idle', workspaceDir: 'proj-a' }) as any),
    archivedFilterState: vi.fn(() => filterState),
    targetPolicyVerdict: vi.fn(() => undefined),
    // Mirrors the real classifier: `archived` is decided by the FILTER's id set
    // (that is why the filter state is a dependency at all), `subagent` by
    // origin. Getting this wrong in the fixture made the test read 0 archived,
    // which is the difference between testing the count and testing the mock.
    classifyTarget: vi.fn((id: string, origin?: string) => {
      const ids: string[] = filterState.state === 'available' ? filterState.ids : []
      if (ids.includes(id)) return 'archived'
      if (origin === 'subagent') return 'subagent'
      return origin !== undefined ? 'unknown' : 'eligible'
    }),
  }
  const lifecycle = { queueForDormant: vi.fn(async () => 'queued' as const), queuedCount: vi.fn(async () => 0) }
  const budget = { check: vi.fn() }
  const schedule = { list: vi.fn(async () => [] as any[]), create: vi.fn(), cancel: vi.fn() }
  const defs = buildTools({ ctx, broker, discovery, lifecycle, budget, schedule } as any)
  const by = (n: string) => defs.find((d) => d.name === n) as unknown as Tool
  return { by, discovery }
}

const rowsTwoProjects = [
  { sessionId: 'sess-a', title: 'me', state: 'live-idle', workspaceDir: 'proj-a' },
  { sessionId: 's-target', title: 'easyeda work', state: 'live-idle', workspaceDir: 'proj-b' },
]

describe('discovery surface states its scope', () => {
  /**
   * ★ The regression this batch fixes: a cross-project lookup used to answer
   * with a bare `No sessions found.`, which is indistinguishable from a true
   * absence. The scope and the escape hatch must both be on the receipt.
   */
  it('an empty scoped result names the workspace AND how to widen the search', async () => {
    const { by } = makeTools(rowsTwoProjects)
    const out = await by('s2s_sessions').execute({ query: 'easyeda' }, { agent: { id: 'sess-a' } })
    // The target really is visible with all:true — so the empty answer above is
    // about scope, not about existence. This pair is the whole point.
    expect(out.text).toContain('No sessions matching "easyeda" in the current project (proj-a)')
    expect(out.text).toContain('pass all:true to search every project')
    const wide = await by('s2s_sessions').execute({ query: 'easyeda', all: true }, { agent: { id: 'sess-a' } })
    expect(wide.text).toContain('easyeda work')
    // And when it DID search everywhere, the hint must be gone rather than
    // printed as noise on a successful answer.
    expect(wide.text).not.toContain('pass all:true')
  })

  /** With no caller identity the scope widens, and the label says why. */
  it('names "all projects" (with the reason) when the caller identity is unavailable', async () => {
    const { by } = makeTools(rowsTwoProjects)
    const out = await by('s2s_sessions').execute({ query: 'nothing-matches' }, {})
    expect(out.text).toContain('all projects (caller identity unavailable)')
    expect(out.text).not.toContain('pass all:true')
  })

  /**
   * ★ The second silent filter: archived/subagent rows vanish with no count.
   * A list that silently subtracts is indistinguishable from a short list.
   */
  it('counts the rows its policy hid, and stops counting once they are included', async () => {
    const rows = [
      ...rowsTwoProjects,
      { sessionId: 's-arch-1', title: 'old a', state: 'dormant', workspaceDir: 'proj-a', origin: 'archived' },
      { sessionId: 's-arch-2', title: 'old b', state: 'dormant', workspaceDir: 'proj-a', origin: 'archived' },
      { sessionId: 's-sub-1', title: 'worker', state: 'dormant', workspaceDir: 'proj-a', origin: 'subagent' },
    ]
    const { by } = makeTools(rows, { state: 'available', ids: ['s-arch-1', 's-arch-2'] })
    const narrow = await by('s2s_sessions').execute({ all: true }, { agent: { id: 'sess-a' } })
    expect(narrow.text).toContain('2 archived')
    expect(narrow.text).toContain('1 subagent')
    expect(narrow.text).toContain('pass include_archived / include_subagents')
    expect(narrow.text).not.toContain('old a')
    const wide = await by('s2s_sessions').execute({ all: true, include_archived: true, include_subagents: true }, { agent: { id: 'sess-a' } })
    expect(wide.text).toContain('old a')
    expect(wide.text).not.toContain('hidden by policy')
  })

  /** `s2s_peers` answers the same question for live rows and must scope too. */
  it('s2s_peers also states its scope on an empty answer', async () => {
    const { by } = makeTools([{ sessionId: 'sess-a', title: 'me', state: 'dormant', workspaceDir: 'proj-a' }])
    const out = await by('s2s_peers').execute({}, { agent: { id: 'sess-a' } })
    expect(out.text).toContain('No live sessions in the current project (proj-a).')
    expect(out.text).toContain('[searched: ')
  })
})
