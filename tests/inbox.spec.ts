/**
 * `s2s_inbox` — the only surface that can order or retract a queued message.
 *
 * What is worth testing here is the ORDER of the decisions and the honesty of
 * every failure branch, not the wording:
 *
 * 1. The ledger is asked **before** the mailbox file is removed. Asked the other
 *    way round, a message that was already handed over loses its file and the
 *    caller is told "withdrew" about something still sitting in the target's
 *    queue — the overclaim this feature exists to avoid.
 * 2. `conflict` must remove **nothing** (a concurrent writer owns the row).
 * 3. A terminal row that is *not* "handed over" (cancelled / dead_letter /
 *    legacy_unverifiable) is the case where the file is deliberately KEPT, so
 *    saying "it left the mailbox" there is false in the opposite direction.
 * 4. "No file" must never be reported as "will be handed over next drain".
 */
import { describe, expect, it, vi } from 'vitest'
import { buildTools } from '../src/tools.ts'
import { S2sError } from '../src/error.ts'

type CancelOutcome = { outcome: string, status?: string }

function harness(options: { entries?: Array<Record<string, unknown>>, cancel?: CancelOutcome, withdraw?: boolean, open?: boolean } = {}) {
  const queuedFor = vi.fn(async () => options.entries ?? [])
  const withdrawQueued = vi.fn(async () => options.withdraw ?? true)
  const cancel = vi.fn(async () => options.cancel ?? { outcome: 'cancelled', revision: 1 })
  const defs = buildTools({
    ctx: { on: vi.fn(() => vi.fn()) },
    broker: { deliver: vi.fn(), history: vi.fn(() => []) },
    discovery: { list: vi.fn(async () => []), resolve: vi.fn(async () => ({ kind: 'not-found', name: 'x', candidates: [] })) },
    lifecycle: { queuedFor, withdrawQueued } as never,
    ledger: { cancel, isOpen: options.open !== false } as never,
  } as never)
  const tool = defs.find(definition => definition.name === 's2s_inbox')
  if (tool === undefined) throw new Error('s2s_inbox is not registered')
  return { tool, queuedFor, withdrawQueued, cancel }
}

const exec = { agent: { id: 'session-caller' } } as never

function textOf(out: unknown): string {
  const record = out as { text?: string, content?: Array<{ text?: string }> }
  if (typeof record.text === 'string') return record.text
  return String(record.content?.[0]?.text ?? '')
}

describe('s2s_inbox', () => {
  it('lists the hand-over order, not the arrival order', async () => {
    const { tool } = harness({
      entries: [
        { msgId: 'low', from: 'a', text: 'x', priority: 'low', createdAt: 1 },
        { msgId: 'high', from: 'b', text: 'y', priority: 'high', createdAt: 2 },
        { msgId: 'plain', from: 'c', text: 'z', createdAt: 3 },
        { msgId: 'bogus', from: 'd', text: 'w', priority: 'urgent', createdAt: 4 },
      ],
    })
    const text = textOf(await tool.execute({ action: 'list' }, exec))
    const positions = ['high', 'plain', 'bogus', 'low'].map(id => text.indexOf('- ' + id))
    expect(positions.every(index => index >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
    expect(text).toContain('priority=high')
    expect(text).toContain('priority=normal')
  })

  it('refuses a message that already left the mailbox, and touches no file', async () => {
    const { tool, withdrawQueued, cancel } = harness({ cancel: { outcome: 'not-cancellable', status: 'inboxed' } })
    await expect(tool.execute({ action: 'withdraw', msg_id: 'm-1', session_id: 'session-b' }, exec))
      .rejects.toMatchObject({ code: 'S2S_NOT_RETRACTABLE' })
    expect(cancel).toHaveBeenCalledTimes(1)
    // The ordering claim: the refusal happens BEFORE any removal.
    expect(withdrawQueued).not.toHaveBeenCalled()
  })

  it('withdraws a still-queued message: file removed, row cancelled, both stated', async () => {
    const { tool, withdrawQueued } = harness({ withdraw: true })
    const text = textOf(await tool.execute({ action: 'withdraw', msg_id: 'm-2', session_id: 'session-b' }, exec))
    expect(withdrawQueued).toHaveBeenCalledWith('session-b', 'm-2')
    expect(text).toContain('Withdrew m-2')
    expect(text).toContain('cancelled its ledger row')
  })

  it('removes nothing when the row changed under it (conflict)', async () => {
    const { tool, withdrawQueued } = harness({ cancel: { outcome: 'conflict' }, withdraw: true })
    const text = textOf(await tool.execute({ action: 'withdraw', msg_id: 'm-3', session_id: 'session-b' }, exec))
    expect(withdrawQueued).not.toHaveBeenCalled()
    expect(text).toContain('NOTHING was removed')
    expect(text).not.toContain('Withdrew')
  })

  it('drops the file for an untracked message and says the ledger had no row', async () => {
    const { tool, withdrawQueued } = harness({ cancel: { outcome: 'not-found' }, withdraw: true })
    const text = textOf(await tool.execute({ action: 'withdraw', msg_id: 'm-4', session_id: 'session-b' }, exec))
    expect(withdrawQueued).toHaveBeenCalledWith('session-b', 'm-4')
    expect(text).toContain('nothing to cancel')
  })

  it('cleans up a terminal-but-not-handed-over row without pretending it left the mailbox', async () => {
    const { tool, withdrawQueued } = harness({ cancel: { outcome: 'not-cancellable', status: 'cancelled' }, withdraw: true })
    const text = textOf(await tool.execute({ action: 'withdraw', msg_id: 'm-5', session_id: 'session-b' }, exec))
    expect(withdrawQueued).toHaveBeenCalledWith('session-b', 'm-5')
    expect(text).toContain('already terminal')
    expect(text).not.toContain('left the mailbox')
    expect(text).not.toContain('Withdrew')
  })

  it('never claims a future hand-over when the file is already gone', async () => {
    const { tool } = harness({ withdraw: false })
    const text = textOf(await tool.execute({ action: 'withdraw', msg_id: 'm-6', session_id: 'session-b' }, exec))
    expect(text).not.toContain('Withdrew')
    expect(text).not.toContain('the next drain hands it over')
    expect(text).toContain('no file left to remove')
  })

  it('asks for the recipient session instead of defaulting to the caller', async () => {
    const { tool, withdrawQueued } = harness()
    const text = textOf(await tool.execute({ action: 'withdraw', msg_id: 'm-7' }, exec))
    expect(text).toContain('needs session_id')
    expect(withdrawQueued).not.toHaveBeenCalled()
  })

  it('says the row state was untouched when the ledger is not open', async () => {
    const { tool, withdrawQueued, cancel } = harness({ open: false, withdraw: true })
    const text = textOf(await tool.execute({ action: 'withdraw', msg_id: 'm-8', session_id: 'session-b' }, exec))
    expect(cancel).not.toHaveBeenCalled()
    expect(withdrawQueued).toHaveBeenCalledWith('session-b', 'm-8')
    expect(text).toContain('row state is unchanged')
  })

  it('reports an empty mailbox', async () => {
    const { tool } = harness({ entries: [] })
    const text = textOf(await tool.execute({ action: 'list' }, exec))
    expect(text).toContain('nothing queued')
    expect(text).toContain('caller')
  })

  it('uses the documented code for the refusal', async () => {
    const { tool } = harness({ cancel: { outcome: 'not-cancellable', status: 'landed' } })
    await expect(tool.execute({ action: 'withdraw', msg_id: 'm-9', session_id: 'session-b' }, exec)).rejects.toBeInstanceOf(S2sError)
  })
})