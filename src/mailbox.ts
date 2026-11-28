/**
 * The dormant-session mailbox: one durable JSON file per queued message
 * under `<mailboxDir>/<sessionId>/<msgId>.json`. Files survive restarts and
 * are removed as they drain, so an empty mailbox is an empty directory.
 * @module dsh-s2s/mailbox
 */

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { S2sError } from './error.ts'

/** One queued message for a dormant session. */
export interface MailboxEntry {
  /** Idempotency / dedup key; also the file name stem. */
  readonly msgId: string
  /** The sending party label (roster name or tool caller). */
  readonly from: string
  /** The message text. */
  readonly text: string
  /** Optional project message reference this entry replies to. */
  readonly replyTo?: string
  /**
   * Hand-over mode chosen by the sender; see `S2sDeliveryMode`.
   *
   * Optional because entries written before this field existed must keep
   * loading, and `undefined` therefore means `'queue'` — the safe default,
   * which is also what those entries got in practice whenever the target was
   * idle at drain time.
   */
  readonly mode?: 'queue' | 'steer'
  /** Enqueue epoch ms. */
  readonly createdAt: number
}

/** Session ids become path segments; anything else is rejected. */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * The durable mailbox. Writes are atomic (tmp + rename); unreadable entries
 * are skipped with a warning instead of poisoning the drain.
 */
export class S2sMailbox {
  private readonly rootDir: string

  constructor(rootDir?: string) {
    this.rootDir = rootDir ?? join(homedir(), '.dsh', 's2s', 'mailboxes')
  }

  /**
   * Queue one entry; same-session duplicate msgIds are IDEMPOTENT (T30).
   *
   * The comment always claimed idempotency, but the filename embeds
   * `createdAt`, so re-enqueueing the same msgId after a refusal (the T30
   * per-entry path re-enqueues refused entries) created a SECOND file — two
   * copies of one message, both later delivered. Before writing, any existing
   * file for the same msgId is removed.
   */
  async enqueue(sessionId: string, entry: MailboxEntry): Promise<void> {
    const dir = this.dirFor(sessionId)
    await mkdir(dir, { recursive: true })
    // Idempotence: remove any earlier file carrying this same msgId, whatever
    // its timestamp prefix was.
    const names = await readdir(dir).catch(() => [] as string[])
    for (const name of names) {
      if (name.endsWith('.json') && name.includes('-' + entry.msgId + '.json')) {
        await rm(join(dir, name), { force: true }).catch(() => undefined)
      }
    }
    // Name files with a zero-padded epoch prefix so a lexicographic
    // readdir is already chronological, independent of msgId contents.
    const file = join(dir, `${String(entry.createdAt).padStart(15, '0')}-${entry.msgId}.json`)
    const tmp = `${file}.tmp`
    await writeFile(tmp, JSON.stringify(entry), 'utf8')
    await rename(tmp, file)
  }

  /**
   * Take every entry (oldest first) and remove its file.
   *
   * `opts.keep` is the T19 hook: it is asked **before** an entry is removed, and
   * returning `false` leaves the file exactly where it was — not read into the
   * result, not deleted. That ordering is the whole point. The alternative design
   * — take everything, then re-enqueue whatever is not due yet — has a crash window
   * between `rm` and the rewrite: a process that dies there leaves the message with
   * no file and a ledger row still `queued`, and `recoverInterrupted()` repairs only
   * `delivering` rows, so nothing would ever look for it again. Deciding first
   * closes the window instead of narrowing it, and also stops a backed-off entry
   * from being rewritten to disk on every pass.
   *
   * A filter that **throws** is treated as "do not take". The caller owns the
   * policy (the lifecycle's filter already falls back to delivering when the ledger
   * cannot answer, per T6b); the mailbox must not invent a second policy on top.
   */
  async drain(
    sessionId: string,
    opts: { keep?: (entry: MailboxEntry) => boolean | Promise<boolean> } = {},
  ): Promise<MailboxEntry[]> {
    const dir = this.dirFor(sessionId)
    const names = await readdir(dir).catch(() => [] as string[])
    const entries: MailboxEntry[] = []
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue
      const file = join(dir, name)
      try {
        const entry = JSON.parse(await readFile(file, 'utf8')) as MailboxEntry
        if (opts.keep !== undefined) {
          let take = false
          try {
            take = await opts.keep(entry)
          } catch {
            take = false
          }
          if (!take) continue
        }
        entries.push(entry)
        await rm(file, { force: true })
      } catch (error) {
        // A corrupt or vanished entry must not block the rest of the drain,
        // and it must not linger: remove it so count() stays truthful.
        await rm(file, { force: true }).catch(() => undefined)
        console.warn(`s2s mailbox: removed unreadable entry ${name}: ${String(error)}`)
      }
    }
    return entries
  }

  /** Queued entry count for one session. */
  async count(sessionId: string): Promise<number> {
    const dir = this.dirFor(sessionId)
    const names = await readdir(dir).catch(() => [] as string[])
    return names.filter(name => name.endsWith('.json')).length
  }

  /**
   * NON-destructive read of every queued entry, oldest first (T30).
   *
   * `drain()` removes the files it reads, which is exactly wrong for the
   * target-policy gate: a refusal must KEEP the user's queue intact while the
   * caller cancels the corresponding ledger rows by msgId. This peek reads the
   * same files without removing anything.
   */
  async peek(sessionId: string): Promise<MailboxEntry[]> {
    const dir = this.dirFor(sessionId)
    const names = await readdir(dir).catch(() => [] as string[])
    const entries: MailboxEntry[] = []
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue
      try {
        entries.push(JSON.parse(await readFile(join(dir, name), 'utf8')) as MailboxEntry)
      } catch (error) {
        console.warn(`s2s mailbox: skipped unreadable entry ${name} during peek: ${String(error)}`)
      }
    }
    return entries
  }

  /**
   * Session ids that currently hold at least one queued entry (T19).
   *
   * This exists because the fallback pass needs a **target set**, and the ledger
   * cannot supply one: queued rows carry `resolvedSessionId: null` — that field is
   * written only by `markInboxed`, when the message is actually handed over — so
   * "which session should be drained for this due row?" has no answer in the
   * ledger. The mailbox is keyed by session id and is where undelivered work
   * actually lives, so it is the one surface that can answer.
   *
   * Directory names are the session ids (`dirFor`), but they are re-validated here
   * rather than trusted: a stray directory in the mailbox root must not be
   * reported as a session and then handed to `agents.get`.
   */
  async sessionsWithEntries(): Promise<string[]> {
    const names = await readdir(this.rootDir).catch(() => [] as string[])
    const sessions: string[] = []
    for (const name of names.sort()) {
      if (!SESSION_ID_RE.test(name)) continue
      const dir = join(this.rootDir, name)
      try {
        if (!(await stat(dir)).isDirectory()) continue
        const files = await readdir(dir)
        if (files.some(file => file.endsWith('.json'))) sessions.push(name)
      } catch {
        // An unreadable directory must not abort the enumeration; the next pass
        // will try again and `drain` will surface the real error.
        continue
      }
    }
    return sessions
  }

  private dirFor(sessionId: string): string {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new S2sError(`s2s mailbox: unsafe session id ${JSON.stringify(sessionId)}`, 'S2S_INVALID_MESSAGE')
    }
    return join(this.rootDir, sessionId)
  }
}

/** Ensure a mailbox directory exists (used by spec setup to pre-seed). */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
}

/** Entry file mtime, when present (used by drain ordering guarantees). */
export async function fileMtime(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return undefined
  }
}
