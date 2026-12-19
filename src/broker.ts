/**
 * The in-process s2s broker: deliver a message straight into a live session
 * by its id, through the idle-aware injection idiom. No hub, no socket, no
 * network — both sessions live in this process and share the agent registry.
 * Also keeps a process-scoped message log for `s2s_history` (not durable).
 * @module dsh-s2s/broker
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { S2sError } from './error.ts'
import { S2S_MESSAGE_SOURCE } from './source.ts'

/**
 * The loop-side members this plugin delivers through.
 *
 * ★ These live on `ReactLoopAgent` (`@deepseek-ai/dsh-agent-loop`), NOT on the
 * `Agent` interface of `@deepseek-ai/dsh-agent` — whose 0.3 declaration carries
 * only `id`. The peer declaration now names the loop package for that reason
 * (issue #2), and this list is the contract it promises: when a host exposes a
 * different Agent, delivery must fail with a readable compatibility error at the
 * first call instead of a `TypeError` from deep inside a property read.
 */
export const REQUIRED_AGENT_CAPABILITIES = ['followup', 'inject', 'status'] as const

/**
 * `inbox` is deliberately NOT required: `readPendingInbox` already degrades to
 * "not reported" when it is missing or an unexpected shape, and a delivery that
 * cannot count the queue is still a correct delivery. Requiring it would fail
 * perfectly good hosts (and every stub fixture) over a diagnostic detail.
 */
export const OPTIONAL_AGENT_CAPABILITIES = ['inbox'] as const

/**
 * Which of {@link REQUIRED_AGENT_CAPABILITIES} an agent does not expose.
 *
 * Total by construction: a non-object, a throwing getter or a missing member all
 * report the name rather than throwing, so the caller can turn the result into a
 * diagnostic. An empty array means the delivery idiom is fully available.
 * @param agent - the candidate live agent.
 * @returns names of missing members, in contract order.
 */
export function missingAgentCapabilities(agent: unknown): string[] {
  if (agent === undefined || agent === null || typeof agent !== 'object') return [...REQUIRED_AGENT_CAPABILITIES]
  const view = agent as Record<string, unknown>
  const missing: string[] = []
  for (const name of REQUIRED_AGENT_CAPABILITIES) {
    try {
      const value = view[name]
      // `followup`/`inject` are called; `status` is read as a value; `inbox` may
      // legitimately be empty but must exist, or the pending counts are fiction.
      const ok = name === 'followup' || name === 'inject' ? typeof value === 'function' : value !== undefined
      if (!ok) missing.push(name)
    } catch {
      missing.push(name)
    }
  }
  return missing
}
/**
 * How a message should be handed to a **busy** target.
 *
 * The distinction is about the SENDER's intent, not the target's state. The old
 * code inferred one from the other: it injected whenever the target happened to
 * be mid-turn. Measured over 7 sessions / 1019 deliveries, that branch decided
 * **443 (43.5%)** of all deliveries — not an edge case — and only 5.6% of those
 * were even visible to the model within a second (13% took 1-10 minutes, 1% up
 * to an hour). A sender who meant "here is a job" got "a remark dropped into
 * whatever you were doing", and nothing said so.
 *
 * - `queue` (default) — never inject. A busy target gets an ordinary follow-up
 *   turn, which `followup()` **wakes** the driver for: the message runs after
 *   the current turn ends, and it cannot be silently discarded. This matches
 *   what the scheduler in `schedule.ts` already does ("Busy: do NOT interrupt
 *   and do NOT drop").
 * - `steer` — inject into the running turn, claimed at the **next step
 *   boundary**. Use it when you actually mean to redirect work in progress.
 *   It carries **no delivery guarantee**: `inject()` is documented as possibly
 *   missing a step whose batch was already claimed, and as discardable when the
 *   turn is cancelled or disposed.
 */
export type S2sDeliveryMode = 'queue' | 'steer'

/** Every accepted spelling, for validation and for the tool's enum. */
export const S2S_DELIVERY_MODES = ['queue', 'steer'] as const

/**
 * `auto` is accepted **only** as a compatibility alias for `steer` — it names
 * the old implicit behaviour so an existing caller can keep it on purpose
 * instead of by accident. It is not offered as a default and not documented as
 * a third semantic: two names for one behaviour is enough.
 */
export function normalizeDeliveryMode(value: unknown): S2sDeliveryMode | undefined {
  if (value === undefined) return 'queue'
  if (value === 'queue' || value === 'steer') return value
  if (value === 'auto') return 'steer'
  return undefined
}

export interface S2sDeliverInput {
  from: string
  text: string
  msgId: string
  replyTo?: string
  /** Defaults to `'queue'`; see {@link S2sDeliveryMode}. */
  mode?: S2sDeliveryMode
  /**
   * Queue priority, used ONLY while the message is still in the mailbox.
   *
   * On the live path the message is handed over immediately, so the field is
   * inert there — it exists so a dormant target can still be told that this
   * message was marked urgent, and so the header the recipient reads says so.
   */
  priority?: 'high' | 'normal' | 'low'
}

export interface S2sBrokerRecord extends S2sDeliverInput {
  sessionId: string
  createdAt: number
}

export type S2sDeliverState = 'idle' | 'busy' | 'absent'

/**
 * What one `deliver()` actually did.
 *
 * `state` is the target's condition; `via` is the hand-over the caller got.
 * Reporting them separately is the point: "busy" alone used to leave a reader
 * unable to tell an injected remark from a queued turn, and those differ in
 * both latency and whether the message is guaranteed to arrive at all.
 */
export interface S2sDeliverOutcome {
  readonly state: S2sDeliverState
  /** Absent when `state === 'absent'` — nothing was handed to anyone. */
  readonly via?: 'followup' | 'inject'
  /**
   * How much input is still waiting in the target's own inbox AFTER this
   * hand-over — `agent.inbox.nextTurn` plus `agent.inbox.nextStep`.
   *
   * ★ Why this is reported at all (measured 2026-11-29): a `followup` message
   * goes into `nextTurn`, which is drained by whichever turn the host next
   * starts — and one turn does NOT consume one message. Measured on gochat
   * `1696f9ef`: 57 turns consumed 0, 1 or as many as 9 messages each, and one
   * message queued at 12:22:20Z was still unconsumed nine minutes later while a
   * sibling queued a minute earlier had landed. So "handed over" and "will be
   * consumed by the next turn" are different facts, and before this field the
   * receipt could only promise the first.
   *
   * Absent when the target exposes no readable inbox — absence must never be
   * rendered as `0` (that is the "0 means two things" defect this repo has
   * fixed twice already).
   */
  readonly pendingInbox?: { readonly nextTurn: number, readonly nextStep: number }
}

export class S2sBroker extends Service {
  static inject = ['agents']

  private readonly records = new Map<string, S2sBrokerRecord[]>()
  private static readonly HISTORY_LIMIT = 200

  constructor(ctx: Context) {
    super(ctx, 's2sBroker')
  }

  /** The live agent for one session id, when registered. */
  liveAgent(sessionId: string): Agent | undefined {
    return this.ctx.agents.get(SessionId(sessionId))
  }

  /**
   * Deliver one message into a live session.
   *
   * An idle target always gets a follow-up turn. For a **busy** target the
   * caller's {@link S2sDeliveryMode} decides: `queue` (default) still uses a
   * follow-up turn — it lands after the current turn ends and the driver is
   * woken for it — while `steer` injects into the running turn at its next
   * step boundary.
   *
   * @returns the target's state and, when something was handed over, how.
   *   `state === 'absent'` means no live agent (the caller should route to the
   *   lifecycle/mailbox path).
   */
  deliver(sessionId: string, input: S2sDeliverInput): S2sDeliverOutcome {
    const agent = this.liveAgent(sessionId)
    if (agent === undefined) return { state: 'absent' }
    // ★ Fail loud and readable, before touching the idiom (issue #2). Without
    // this, a host whose Agent lacks `followup`/`inject` surfaced as
    // `TypeError: agent.followup is not a function` — indistinguishable from a
    // bug in this plugin and impossible to attribute to a version mismatch.
    const missing = missingAgentCapabilities(agent)
    if (missing.length > 0) {
      throw new S2sError(
        's2s broker: this session\'s Agent exposes no ' + missing.join(' / ')
        + ' — the delivery idiom comes from @deepseek-ai/dsh-agent-loop (ReactLoopAgent), '
        + 'not from @deepseek-ai/dsh-agent; the installed host does not match the peer range',
        'S2S_INCOMPATIBLE_AGENT',
      )
    }
    // `msgId` goes in the header so it survives into the target's session log:
    // `source` is a constant (`{kind:'dsh-s2s'}`) and carries no id, so before
    // this the id existed only in this process's Map and a delivery could not
    // be matched to its log entry after a restart. Ledger `landed` derivation
    // depends on finding this token in the target's log.
    // Priority goes on a SECOND line, never inside the header.
    // The browser half parses that header positionally (`at=… replyTo=…\n`), so
    // an extra token in the middle cost it `replyTo` and pushed the token into
    // the body — measured 2026-12-18 by running the real regex. A separate line
    // keeps every existing parser byte-compatible while still telling the
    // recipient, and anything reading the log, that this one was marked urgent.
    const header = `[s2s message] msgId=${input.msgId} from=${input.from} at=${new Date().toISOString()}${input.replyTo ? ` replyTo=${input.replyTo}` : ''}`
    const text = input.priority === undefined || input.priority === 'normal'
      ? `${header}
${input.text}`
      : `${header}
[s2s-priority] ${input.priority}
${input.text}`
    const userMessage = createUserMessage({
      content: [{ type: 'text', text }],
      source: S2S_MESSAGE_SOURCE,
    })
    const busy = agent.status !== 'idle'
    // ★ Injects ONLY when the sender asked for it. The default queues a real
    // follow-up turn, which is the one hand-over with a wake and therefore with
    // a delivery guarantee (see S2sDeliveryMode for the measured cost of the
    // old "infer the intent from the target's state" rule).
    const inject = busy && (input.mode ?? 'queue') === 'steer'
    if (inject) agent.inject(userMessage)
    else agent.followup(userMessage)
    this.note(sessionId, input)
    // Read AFTER the hand-over, so the number describes what is still waiting
    // (and therefore includes this message when it queued rather than injected).
    // Guarded per-call: a target whose inbox cannot be read yields NO field,
    // never a fabricated zero.
    const pendingInbox = this.readPendingInbox(agent)
    return {
      state: busy ? 'busy' : 'idle',
      via: inject ? 'inject' : 'followup',
      ...(pendingInbox === undefined ? {} : { pendingInbox }),
    }
  }

  /**
   * The target's own pending-input counts, or `undefined` when unreadable.
   *
   * Deliberately total: any shape mismatch (older host, stub agent, a property
   * that throws) degrades to `undefined`, because the caller renders absence as
   * "not reported" and a wrong number here would be read as a healthy queue.
   */
  private readPendingInbox(agent: Agent): { nextTurn: number, nextStep: number } | undefined {
    try {
      const inbox = agent.inbox as { nextTurn?: readonly unknown[], nextStep?: readonly unknown[] } | undefined
      if (inbox === undefined || inbox === null) return undefined
      const nextTurn = inbox.nextTurn
      const nextStep = inbox.nextStep
      if (!Array.isArray(nextTurn) || !Array.isArray(nextStep)) return undefined
      return { nextTurn: nextTurn.length, nextStep: nextStep.length }
    } catch {
      return undefined
    }
  }

  /**
   * Pending input for a session **by id**, for `s2s_status`.
   *
   * Public because the same reading must be available outside a delivery: the
   * receipt reports the depth at hand-over, but a reader asking "what is stuck
   * on that target right now" has no receipt to look at. Returns `undefined`
   * when the session has no live agent (nothing to read — NOT zero) or when the
   * inbox is unreadable; the caller must keep those two apart from `{0,0}`.
   */
  pendingFor(sessionId: string): { live: boolean, pending?: { nextTurn: number, nextStep: number } } {
    const agent = this.agentForReading(sessionId)
    if (agent === undefined) return { live: false }
    const pending = this.readPendingInbox(agent)
    return pending === undefined ? { live: true } : { live: true, pending }
  }

  /**
   * The live agent for a **read**, tolerating both id spellings.
   *
   * ★ Why this exists at all (measured 2026-12-04): the agent registry keys a
   * session as `session-<uuid>`, while `s2s_sessions` shows an 8-hex prefix and
   * callers naturally pass either that or the bare uuid. `agents.get()` is an
   * exact lookup with no prefix resolution, so `pendingFor()` answered
   * `{ live: false }` for a session that was live and running — and `s2s_status`
   * rendered that as *"no live agent, so there is no target inbox to read"*.
   *
   * The same session, two spellings, opposite answers:
   *   `1696f9ef-abd9-…`           → no live agent      (wrong)
   *   `session-1696f9ef-abd9-…`   → 0 queued, 0 step    (right)
   *
   * That is the defect the inbox line was written to prevent, arriving through
   * the line itself. A read must not turn a lookup miss into a claim about the
   * world, so this tries the registry's own spelling before giving up.
   *
   * Deliberately **not** used by {@link deliver}: delivery takes a resolved id
   * already, and a hand-over must stay an exact match rather than guess.
   */
  private agentForReading(sessionId: string): Agent | undefined {
    const direct = this.liveAgent(sessionId)
    if (direct !== undefined) return direct
    // Only the `session-` prefix is filled in; a short prefix is NOT resolved
    // here, because that would need a corpus scan and would let a typo pick a
    // session. Callers holding a short id must resolve it first.
    return sessionId.startsWith('session-') ? undefined : this.liveAgent('session-' + sessionId)
  }

  /** Recent process-scoped messages for one session (oldest last). */
  history(sessionId: string, opts: { limit?: number } = {}): S2sBrokerRecord[] {
    const limit = opts.limit ?? 50
    const records = this.records.get(sessionId) ?? []
    return records.slice(Math.max(0, records.length - limit))
  }

  private note(sessionId: string, input: S2sDeliverInput): void {
    const list = this.records.get(sessionId) ?? []
    list.push({ sessionId, ...input, createdAt: Date.now() })
    if (list.length > S2sBroker.HISTORY_LIMIT) list.splice(0, list.length - S2sBroker.HISTORY_LIMIT)
    this.records.set(sessionId, list)
  }

  static assertSafeSessionId(sessionId: string): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) {
      throw new S2sError(`unsafe session id ${JSON.stringify(sessionId)}`, 'S2S_INVALID_MESSAGE')
    }
  }
}
