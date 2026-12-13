import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { buildTools } from '../src/tools.ts'
import { readProjectionTitle, readProjectionUpdatedAt } from '../src/projection-read.ts'

const header = { id: 'a' }
function fake(services: Record<string, unknown>) {
  return { get: (key: string) => services[key] } as unknown as Context
}

it('prefers the current title, including an explicitly untitled session', () => {
  const cachedSnapshot = vi.fn()
  const ctx = fake({ sessionProjections: { getProjectionsFromCache: () => ({ values: { title: null } }) },
    sessionProjectionCache: { cachedSnapshot } })
  expect(readProjectionTitle(ctx, header)).toEqual({ title: undefined })
  expect(cachedSnapshot).not.toHaveBeenCalled()
})

it('requests only title on the lower-format retry', () => {
  const getProjectionsFromCache = vi.fn().mockReturnValueOnce(undefined).mockReturnValueOnce({ values: { title: 'prior' } })
  expect(readProjectionTitle(fake({ sessionProjections: { getProjectionsFromCache } }), header)?.title).toBe('prior')
  expect(getProjectionsFromCache.mock.calls).toEqual([[header, ['title']], [header, ['title'], { acceptLowerFormatVersion: true }]])
})

it('keeps the old face reachable after a service throws', () => {
  const ctx = fake({ sessionProjections: { getProjectionsFromCache() { throw Error('cache') } },
    sessionProjectionCache: { cachedSnapshot: () => ({ values: { title: 'old' } }) } })
  expect(readProjectionTitle(ctx, header)?.title).toBe('old')
})

it('reads updatedAt from host state, not the string projection', () => {
  const getStatesFromCache = vi.fn(() => ({ states: { titleSnapshot: { updatedAt: 42 } } }))
  expect(readProjectionUpdatedAt(fake({ sessionData: { getStatesFromCache } }), header)).toBe(42)
  expect(getStatesFromCache).toHaveBeenCalledWith(header, ['titleSnapshot'])
})

it('rejects invalid times and still accepts legacy timestamps', () => {
  const ctx = fake({ sessionData: { getStatesFromCache: () => ({ states: { titleSnapshot: { updatedAt: Infinity } } }) },
    sessionProjectionCache: { cachedSnapshot: () => ({ values: { title: { updatedAt: 17 } } }) } })
  expect(readProjectionUpdatedAt(ctx, header)).toBe(17)
})

it('reports misses separately on the actual status tool even without a ledger', async () => {
  const ctx = new Context()
  try {
    const status = buildTools({ ctx, broker: { history: () => [] }, discovery: { list: async () => [] } } as never)
      .find(t => t.name === 's2s_status') as unknown as { execute(a: object, b: object): Promise<{ text: string }> }
    expect(readProjectionTitle(ctx, header)).toBeUndefined()
    expect(readProjectionUpdatedAt(ctx, header)).toBeUndefined()
    const { text } = await status.execute({}, { agent: { id: 's' } })
    expect(text).toMatch(/^projection-cache: .*fallbackL3=0 titleMiss=1 .*timeMiss=1 .*lastPath=timeMiss/m)
  } finally { await ctx.fiber.dispose() }
})
