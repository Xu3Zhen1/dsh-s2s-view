import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isBoardRefusal, MAX_BOARD_POSTS, S2sBoard } from '../src/board.ts'
import type { BoardOutcome } from '../src/board.ts'

const dirs: string[] = []
async function tempBoardPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 's2s-board-'))
  dirs.push(dir)
  return join(dir, 'board.json')
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** The post a mutating call wrote, failing the test when it was refused instead. */
function posted(outcome: BoardOutcome): string {
  if (isBoardRefusal(outcome)) throw new Error(`refused: ${outcome.reason}`)
  return outcome.id
}

describe('s2s board', () => {
  it('round-trips topic, content, author and requestId unchanged', async () => {
    const path = await tempBoardPath()
    const board = new S2sBoard(path)
    posted(await board.post({ topic: 'task:pelican-svg', content: 'save this', author: 'qwen', requestId: 'req-ABC-1' }))

    const state = await board.read()
    expect(state.version).toBe(1)
    expect(state.posts).toHaveLength(1)
    const post = state.posts[0]!
    expect(post.topic).toBe('task:pelican-svg')
    expect(post.content).toBe('save this')
    expect(post.author).toBe('qwen')
    // Verbatim, including case: a reply-return loop keys on this exact value.
    expect(post.requestId).toBe('req-ABC-1')
    expect(post.status).toBe('active')

    const text = await readFile(path, 'utf8')
    expect(text).toContain('"requestId": "req-ABC-1"')
    expect(text).not.toContain('request_id')
    expect(text).not.toContain('requestID')
    expect(JSON.parse(text).posts[0].requestId).toBe('req-ABC-1')
  })

  it('reads a missing board as empty instead of throwing', async () => {
    const board = new S2sBoard(await tempBoardPath())
    const state = await board.read()
    expect(state.posts).toEqual([])
    expect(await board.list()).toEqual([])
    expect(state.warning).toBeUndefined()
  })

  /**
   * ★ Each reserved namespace is refused on its own, and the reason names the
   * rule that matched. The bare topic string also appears in the reason, so the
   * assertions look at the parenthesised rule to know *which* rule fired.
   */
  it('refuses every reserved topic prefix with a readable reason', async () => {
    const path = await tempBoardPath()
    const board = new S2sBoard(path)
    const refused: { topic: string; prefix: string }[] = [
      { topic: 'telemetry:traffic', prefix: 'telemetry:' },
      { topic: 'call:abc123', prefix: 'call:' },
      { topic: 'sys:heartbeat', prefix: 'sys:' },
    ]
    for (const { topic, prefix } of refused) {
      const outcome = await board.post({ topic, content: 'payload', author: 'a' })
      expect(isBoardRefusal(outcome)).toBe(true)
      if (!isBoardRefusal(outcome)) continue
      expect(outcome.reason).toMatch(/reserved/)
      expect(outcome.reason).toContain(`(${prefix})`)
    }
    // Nothing reached disk, and a user topic on the same board still posts.
    expect((await board.read()).posts).toEqual([])
    posted(await board.post({ topic: 'task:legit', content: 'ok', author: 'a' }))
    expect((await board.read()).posts.map(post => post.topic)).toEqual(['task:legit'])
  })

  it('also refuses the bare namespace names and telemetry sub-topics', async () => {
    const board = new S2sBoard(await tempBoardPath())
    for (const topic of ['sys', 'telemetry', 'call', 'task:telemetry:x', 'task:audit:call']) {
      const outcome = await board.post({ topic, content: 'x', author: 'a' })
      expect(isBoardRefusal(outcome)).toBe(true)
    }
  })

  /**
   * ★ CAS has two sides: a stale rev must refuse AND leave the bytes alone; a
   * matching rev must still write. Without the second half a CAS that refuses
   * everything would pass this test.
   */
  it('refuses a stale expectedRev and leaves the board bytes identical', async () => {
    const path = await tempBoardPath()
    const board = new S2sBoard(path)
    const revBeforeAnyWrite = await board.rev()
    posted(await board.post({ topic: 'task:n', content: 'one', author: 'a' }))

    const revNow = await board.rev()
    const bytesNow = await readFile(path)

    const stale = await board.post({ topic: 'task:n', content: 'two', author: 'a', expectedRev: revBeforeAnyWrite })
    expect(isBoardRefusal(stale)).toBe(true)
    if (isBoardRefusal(stale)) expect(stale.reason).toMatch(/expectedRev/)

    expect(await board.rev()).toBe(revNow)
    expect((await readFile(path)).equals(bytesNow)).toBe(true)
    expect((await board.read()).posts.map(post => post.content)).toEqual(['one'])

    const accepted = await board.post({ topic: 'task:n', content: 'three', author: 'a', expectedRev: revNow })
    expect(isBoardRefusal(accepted)).toBe(false)
    expect(await board.rev()).not.toBe(revNow)
    expect((await board.read()).posts.map(post => post.content)).toEqual(['one', 'three'])
  })

  it('lands every concurrent post through the chain', async () => {
    const board = new S2sBoard(await tempBoardPath())
    const count = 30
    const outcomes = await Promise.all(
      Array.from({ length: count }, (_, index) =>
        board.post({ topic: 'task:burst', content: `body-${index}`, author: 'a' }),
      ),
    )
    expect(outcomes.filter(isBoardRefusal)).toEqual([])

    const posts = (await board.read()).posts
    expect(posts).toHaveLength(count)
    expect(new Set(posts.map(post => post.id)).size).toBe(count)
    expect(new Set(posts.map(post => post.content)).size).toBe(count)
    expect(posts.every(post => post.topic === 'task:burst')).toBe(true)

    // Newest first: the last one posted is the last one appended.
    const listed = await board.list({ topic: 'task:burst', limit: 100 })
    expect(listed).toHaveLength(count)
    expect(listed[0]!.content).toBe(`body-${count - 1}`)
  })

  /**
   * ★ Malformed input degrades: the caller gets a warning it can act on, and a
   * later post repairs the file. If this threw, one bad byte would take the
   * board down for every session.
   */
  it('degrades a malformed board file to an empty board with a warning', async () => {
    const path = await tempBoardPath()
    await writeFile(path, '{ this is not json', 'utf8')
    const board = new S2sBoard(path)

    const state = await board.read()
    expect(state.posts).toEqual([])
    expect(state.version).toBe(1)
    expect(state.warning).toBeTypeOf('string')
    expect(state.warning).toMatch(/malformed/)
    expect(await board.list()).toEqual([])

    // The corrupted bytes were readable, so a post is allowed to replace them.
    posted(await board.post({ topic: 'task:repair', content: 'ok', author: 'a' }))
    const repaired = await board.read()
    expect(repaired.warning).toBeUndefined()
    expect(repaired.posts.map(post => post.content)).toEqual(['ok'])
  })

  it('refuses past the cap and keeps the posts already on the board', async () => {
    const path = await tempBoardPath()
    const board = new S2sBoard(path, { maxPosts: 3 })
    // The default mirrors the source's `maxPosts || 200`.
    expect(new S2sBoard(await tempBoardPath()).cap).toBe(MAX_BOARD_POSTS)
    expect(MAX_BOARD_POSTS).toBe(200)

    const ids = [
      posted(await board.post({ topic: 'task:cap', content: 'one', author: 'a' })),
      posted(await board.post({ topic: 'task:cap', content: 'two', author: 'a' })),
      posted(await board.post({ topic: 'task:cap', content: 'three', author: 'a' })),
    ]
    const refused = await board.post({ topic: 'task:cap', content: 'four', author: 'a' })
    expect(isBoardRefusal(refused)).toBe(true)
    if (isBoardRefusal(refused)) {
      expect(refused.reason).toMatch(/cap/)
      expect(refused.reason).toContain('3')
      // Not silent eviction: the refusal says the oldest would have been the loss.
      expect(refused.reason).toMatch(/dropping the oldest/)
    }

    const posts = (await board.read()).posts
    expect(posts.map(post => post.id)).toEqual(ids)
    expect(posts.map(post => post.content)).toEqual(['one', 'two', 'three'])
  })

  it('archives on close and deletes on remove, by exact id', async () => {
    const board = new S2sBoard(await tempBoardPath())
    const id = posted(await board.post({ topic: 'task:x', content: 'keep', author: 'a' }))
    const other = posted(await board.post({ topic: 'task:x', content: 'drop', author: 'a' }))

    const closed = await board.close(id)
    expect(isBoardRefusal(closed)).toBe(false)
    if (!isBoardRefusal(closed)) expect(closed.status).toBe('archived')
    expect((await board.list({ topic: 'task:x' })).map(post => post.id)).toEqual([other])
    expect((await board.list({ topic: 'task:x', status: 'all' }))).toHaveLength(2)

    const again = await board.close(id)
    expect(isBoardRefusal(again)).toBe(true)
    if (isBoardRefusal(again)) expect(again.reason).toMatch(/already archived/)

    const removed = await board.remove(other)
    expect(isBoardRefusal(removed)).toBe(false)
    expect((await board.read()).posts.map(post => post.id)).toEqual([id])

    const missing = await board.remove(other)
    expect(isBoardRefusal(missing)).toBe(true)
    if (isBoardRefusal(missing)) expect(missing.reason).toMatch(/No post/)
  })

  it('refuses malformed arguments instead of throwing', async () => {
    const board = new S2sBoard(await tempBoardPath())
    const cases: unknown[] = [
      { topic: '', content: 'x' },
      { topic: '   ', content: 'x' },
      { topic: 'task:a', content: '' },
      { topic: 'task:a', content: 'x', author: '' },
      { topic: 'task:a', content: 'x', requestId: '' },
      { topic: 42, content: 'x' },
      null,
    ]
    for (const input of cases) {
      const outcome = await board.post(input as never)
      expect(isBoardRefusal(outcome)).toBe(true)
      if (isBoardRefusal(outcome)) expect(outcome.reason.length).toBeGreaterThan(0)
    }
    expect((await board.read()).posts).toEqual([])
  })
})