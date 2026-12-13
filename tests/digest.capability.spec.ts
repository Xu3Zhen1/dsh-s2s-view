import { describe, expect, it, vi } from 'vitest'
import { buildDigestTools } from '../src/digest.ts'
import { projectionStatus, readProjectionUpdatedAt } from '../src/projection-read.ts'

vi.mock('@deepseek-ai/dsh-session', () => ({ Session: class {} }))

async function run(readSession?: (id: string) => Promise<unknown>) {
  const query = {
    listSessions: async () => ['aaaa1111', 'bbbb2222'].map(id => ({ header: { id: `session-${id}`, createdAt: 1700000000000 } })),
    readTitleSnapshots: async () => [], readSession,
  }
  const ctx = { get: (name: string) => name === 'sessionQuery' ? query : undefined }
  const tool = buildDigestTools(ctx as never)[0] as unknown as { execute(a: object, e: object): Promise<{ text: string }> }
  return (await tool.execute({}, { agent: undefined })).text
}

describe('digest without a session constructor', () => {
  it('reads only event facts and drops message payloads', async () => {
    const read = vi.fn(async () => ({ events: [{ seq: 1, type: 'user/message', time: 1700000001000, data: { text: 'PRIVATE_BODY' } }] }))
    const text = await run(read)
    expect(read).toHaveBeenCalledTimes(2)
    expect(text).toContain('user/message')
    expect(text).not.toContain('PRIVATE_BODY')
  })
  it('reports missing reader', async () => {
    expect(await run()).toContain('sessionQuery.readSession is unavailable')
  })
  it('reports absent records', async () => {
    expect(await run(async () => null)).toContain('returned no log')
  })
  it('rejects non-array events', async () => {
    expect(await run(async () => ({ events: {} }))).toContain('returned no event log')
  })
  it('rejects a malformed tail instead of reporting the preceding move', async () => {
    const text = await run(async () => ({ events: [{ type: 'tool/call' }, null] }))
    expect(text).toContain('malformed event')
    expect(text).not.toContain('tool/call')
  })
  it('isolates a failed read from a healthy row', async () => {
    const text = await run(async id => {
      if (id.endsWith('1111')) throw new Error('broken record')
      return { events: [{ type: 'tool/result', time: 1700000001000 }] }
    })
    expect(text).toContain('broken record')
    expect(text).toContain('tool/result')
  })
  it('bounds a stuck reader', async () => {
    vi.useFakeTimers()
    try {
      const result = run(() => new Promise(() => {}))
      await vi.advanceTimersByTimeAsync(8001)
      expect(await result).toContain('timed out after 8000ms')
    } finally { vi.useRealTimers() }
  })
})

it('distinguishes missing state service, cache, snapshot and invalid time', () => {
  for (const [key, service] of Object.entries({
    noStateReader: undefined,
    noStateResult: { getStatesFromCache: () => undefined },
    noTitleSnapshot: { getStatesFromCache: () => ({ states: {} }) },
    invalidTitleTime: { getStatesFromCache: () => ({ states: { titleSnapshot: { updatedAt: NaN } } }) },
  })) {
    const count = () => Number(projectionStatus().match(new RegExp(`${key}=(\\d+)`))?.[1])
    const before = count()
    expect(readProjectionUpdatedAt({ get: () => service } as never, {})).toBeUndefined()
    expect(count()).toBe(before + 1)
  }
})
