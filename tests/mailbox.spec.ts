import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { S2sMailbox } from '../src/mailbox.ts'

const dirs: string[] = []
async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 's2s-mbox-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

  describe('s2s mailbox', () => {
    /**
     * Priority ranks the HAND-OVER order, not the arrival order.
     *
     * The point of the field is a low-priority message arriving first being
     * handed over last, so the two orders must be distinguishable in the
     * result: assert both the sequence and that arrival order still decides
     * ties (otherwise a sort by priority alone would scramble everything else).
     */
    it('hands over high before normal before low, and keeps arrival order inside a rank', async () => {
      const box = new S2sMailbox(await tempRoot())
      await box.enqueue('sess-p', { msgId: 'low-1', from: 'a', text: 'l', priority: 'low', createdAt: 1 })
      await box.enqueue('sess-p', { msgId: 'normal-1', from: 'a', text: 'n', priority: 'normal', createdAt: 2 })
      await box.enqueue('sess-p', { msgId: 'high-1', from: 'a', text: 'h', priority: 'high', createdAt: 3 })
      await box.enqueue('sess-p', { msgId: 'low-2', from: 'a', text: 'l', priority: 'low', createdAt: 4 })
      await box.enqueue('sess-p', { msgId: 'high-2', from: 'a', text: 'h', priority: 'high', createdAt: 5 })
      const drained = await box.drain('sess-p')
      expect(drained.map(entry => entry.msgId)).toEqual(['high-1', 'high-2', 'normal-1', 'low-1', 'low-2'])
      expect(await box.count('sess-p')).toBe(0)
    })

    it('treats an entry without a priority as normal (older mailboxes keep loading)', async () => {
      const root = await tempRoot()
      const box = new S2sMailbox(root)
      // Written the way the pre-field code wrote it: no `priority` key at all.
      await mkdir(join(root, 'sess-old'), { recursive: true })
      await writeFile(join(root, 'sess-old', '0000000000000001-legacy.json'), JSON.stringify({ msgId: 'legacy', from: 'a', text: 't', createdAt: 1 }), 'utf8')
      await box.enqueue('sess-old', { msgId: 'high', from: 'a', text: 'h', priority: 'high', createdAt: 2 })
      const drained = await box.drain('sess-old')
      expect(drained.map(entry => entry.msgId)).toEqual(['high', 'legacy'])
      expect(drained.map(e => e.priority ?? 'normal')).toEqual(['high', 'normal'])
    })

    it('removes exactly one entry by msgId and reports whether a file was there', async () => {
      const box = new S2sMailbox(await tempRoot())
      await box.enqueue('sess-r', { msgId: 'keep', from: 'a', text: 'k', createdAt: 1 })
      await box.enqueue('sess-r', { msgId: 'drop', from: 'a', text: 'd', createdAt: 2 })
      expect(await box.remove('sess-r', 'drop')).toBe(true)
      expect(await box.remove('sess-r', 'drop')).toBe(false)
      const left = await box.peek('sess-r')
      expect(left.map(entry => entry.msgId)).toEqual(['keep'])
    })

    /**
     * ★ Identity must be the parsed msgId, never a filename substring.
     *
     * Real msgIds are `m-<epoch>-<suffix>`, so a substring test lets the SUFFIX
     * match a different message: withdrawing `abc123` would delete
     * `m-1700…-abc123` and report success for a message that was never there.
     * `endsWith` is no better — every such filename ends with `-<suffix>.json`.
     */
    it('matches the full msgId, so a suffix cannot delete another message', async () => {
      const box = new S2sMailbox(await tempRoot())
      await box.enqueue('sess-x', { msgId: 'm-1700000000000-abc123', from: 'a', text: 'real', createdAt: 1 })
      expect(await box.remove('sess-x', 'abc123')).toBe(false)
      expect(await box.remove('sess-x', 'm-1700000000-abc123')).toBe(false)
      const left = await box.peek('sess-x')
      expect(left.map(entry => entry.msgId)).toEqual(['m-1700000000000-abc123'])
      expect(await box.remove('sess-x', 'm-1700000000000-abc123')).toBe(true)
    })

    it('ranks an unknown priority value as normal instead of scrambling the sort', async () => {
      const box = new S2sMailbox(await tempRoot())
      // A value written by a newer version (or by hand) must not produce NaN in
      // the comparator: NaN compares "equal" and silently cancels the ordering.
      await box.enqueue('sess-u', { msgId: 'bogus', from: 'a', text: 'b', priority: 'urgent' as never, createdAt: 1 })
      await box.enqueue('sess-u', { msgId: 'high', from: 'a', text: 'h', priority: 'high', createdAt: 2 })
      await box.enqueue('sess-u', { msgId: 'low', from: 'a', text: 'l', priority: 'low', createdAt: 3 })
      const drained = await box.drain('sess-u')
      // high first, then the two normal-ranked ones in arrival order, then low.
      expect(drained.map(entry => entry.msgId)).toEqual(['high', 'bogus', 'low'])
    })

  it('drains chronologically and empties the queue', async () => {
    const box = new S2sMailbox(await tempRoot())
    await box.enqueue('sess-1', { msgId: 'm2', from: 'alice', text: 'second', createdAt: 2 })
    await box.enqueue('sess-1', { msgId: 'm1', from: 'alice', text: 'first', createdAt: 1 })
    expect(await box.count('sess-1')).toBe(2)
    const drained = await box.drain('sess-1')
    expect(drained.map(entry => entry.msgId)).toEqual(['m1', 'm2'])
    expect(await box.count('sess-1')).toBe(0)
  })

  it('rejects unsafe session ids loud', async () => {
    const box = new S2sMailbox(await tempRoot())
    await expect(box.enqueue('../evil', { msgId: 'm', from: 'a', text: 't', createdAt: 1 })).rejects.toThrow(/unsafe/)
    await expect(box.enqueue('a/b', { msgId: 'm', from: 'a', text: 't', createdAt: 1 })).rejects.toThrow(/unsafe/)
  })

  it('skips corrupt entries instead of poisoning the drain', async () => {
    const root = await tempRoot()
    const box = new S2sMailbox(root)
    await box.enqueue('sess-2', { msgId: 'ok', from: 'a', text: 't', createdAt: 5 })
    await writeFile(join(root, 'sess-2', '0000000000000009-bad.json'), 'not json', 'utf8')
    const drained = await box.drain('sess-2')
    expect(drained).toHaveLength(1)
    expect(drained[0]!.msgId).toBe('ok')
    expect(await box.count('sess-2')).toBe(0)
  })

  it('is idempotent per msgId (overwrite, not duplicate)', async () => {
    const box = new S2sMailbox(await tempRoot())
    const entry = { msgId: 'same', from: 'a', text: 't', createdAt: 7 }
    await box.enqueue('sess-3', entry)
    await box.enqueue('sess-3', entry)
    expect(await box.count('sess-3')).toBe(1)
  })
})
