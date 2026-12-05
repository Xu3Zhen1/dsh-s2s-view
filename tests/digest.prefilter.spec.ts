import { describe, expect, it } from 'vitest'
import { buildDigestTools } from '../src/digest.ts'

/**
 * `s2s_digest` must not pay for the whole corpus when the caller named a session.
 *
 * Measured 2026-12-05 on this machine: 181 sessions, and a digest filtered to ONE
 * of them still read **every** session's log — sequentially, in a `for … await`
 * loop — and only then applied the filter. The digest's own title path had
 * already been made late and bounded ("folding all known sessions … blew the 8 s
 * deadline"), but the timeline read never got the same treatment. That is the
 * latency a caller feels as "finding a session takes a long time".
 *
 * The instrument is `readSession`: the timeline capability is built on it, so
 * counting its calls measures exactly how many logs the digest touched.
 */

interface ExecutableTool {
  execute: (args: Record<string, unknown>, exec: unknown) => Promise<{ text: string }>
}

const CREATED = 1_792_776_900_000

/** Id-shaped, and distinct in the last two characters so ordering is readable. */
function idFor(index: number): string {
  return 'session-' + String(index).padStart(8, '0') + '-0000-4000-8000-00000000000' + (index % 10)
}

/** A corpus of `count` sessions whose every log read is recorded. */
function fakeCorpus(count: number) {
  const ids = Array.from({ length: count }, (_v, i) => idFor(i))
  const rows = ids.map((id, i) => ({
    header: { id, createdAt: CREATED - i * 1_000, version: 4 },
    live: false,
    persisted: true,
  }))
  const reads: string[] = []
  return {
    ids,
    reads,
    listSessions: async () => rows,
    readSession: async (sessionId: string) => {
      reads.push(sessionId)
      return {
        events: [{ type: 'turn/end', seq: 7, time: CREATED }],
        session: { version: 4, id: sessionId, createdAt: CREATED },
        inheritedEventCount: 0,
      }
    },
    readTitleSnapshots: async (wanted: readonly string[]) => wanted.map((sessionId) => ({
      sessionId,
      status: 'fulfilled',
      value: {
        session: { version: 4, id: sessionId, createdAt: CREATED },
        title: { title: 'title ' + sessionId.slice(-2), messageSeqs: [], source: 'user', eventSeq: 7, updatedAt: CREATED },
      },
    })),
  }
}

function tool(query: unknown): ExecutableTool {
  const ctx = { get: (name: string) => (name === 'sessionQuery' ? query : undefined) }
  const tools = buildDigestTools(ctx as never)
  const found = tools.find((t) => (t as { name?: string }).name === 's2s_digest')
  if (found === undefined) throw new Error('s2s_digest tool was not registered')
  return found as unknown as ExecutableTool
}

describe('s2s_digest — filtered calls must not read the whole corpus', () => {
  it('★ an exact-id filter reads exactly one log, not every session\'s', async () => {
    const corpus = fakeCorpus(10)
    const out = await tool(corpus).execute({ session_id: corpus.ids[3]! }, { agent: undefined })
    // One read, and it is the session that was asked for.
    expect(corpus.reads).toEqual([corpus.ids[3]])
    // The row still renders — the fast path must not cost the caller their answer.
    expect(out.text).toContain('1 of 1 conversation(s)')
  })

  it('★ a filter that matches nothing by id still scans (title substring must keep working)', async () => {
    const corpus = fakeCorpus(10)
    // `title …` matches no id, so the digest falls back to the full scan in order
    // to keep honouring the title-substring match it advertises.
    const out = await tool(corpus).execute({ session_id: 'no-such-id-anywhere' }, { agent: undefined })
    expect(corpus.reads.length).toBe(10)
    // And it says so, rather than silently returning nothing.
    expect(out.text).toContain('no known session matches')
  })

  it('★ an unfiltered digest still reads them all (and does so in order)', async () => {
    const corpus = fakeCorpus(10)
    await tool(corpus).execute({}, { agent: undefined })
    // Concurrency must not scramble the rows: the read order is still the ingest
    // order, so a later ordering by time stays deterministic.
    expect(corpus.reads).toEqual(corpus.ids)
  })

  /**
   * ★ An unfiltered call on a corpus larger than the page must not read the
   * whole corpus (2026-12-05).
   *
   * Ordering by "last activity" needs the logs, so the digest used to read every
   * one of them (301 here) and then print `limit` (20). That is 15x the work for
   * 1/15th of the answer. It now ranks by a cheap key and examines only the page.
   *
   * The ranking fallback is what this case pins: `cheapUpdatedAt` needs the host
   * projection cache, which this fake does not provide, so ranking must fall back
   * to `createdAt` — and the examined set must be the NEWEST by that key, not an
   * arbitrary slice.
   */
  it('★ an unfiltered call larger than the page reads only the page, and says so', async () => {
    const corpus = fakeCorpus(40)
    const out = await tool(corpus).execute({}, { agent: undefined })
    // `createdAt = CREATED - i*1000`, so ids[0] is newest; the page is the first 20.
    expect(corpus.reads).toEqual(corpus.ids.slice(0, 20))
    // The denominator stays the whole corpus, or the count would understate it.
    expect(out.text).toContain('20 of 40 conversation(s)')
    // And the bounding is declared — a partial read must not read as a full scan.
    expect(out.text).toContain('[examined]')
    expect(out.text).toContain('were NOT examined')
  })

  it('★ a filter still reads exactly one log even when the corpus is far larger than the page', async () => {
    const corpus = fakeCorpus(40)
    await tool(corpus).execute({ session_id: corpus.ids[7]! }, { agent: undefined })
    // The bounded unfiltered path must not swallow the exact-match fast path.
    expect(corpus.reads).toEqual([corpus.ids[7]])
  })
})