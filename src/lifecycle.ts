/**
 * The session-lifecycle service: durable mailbox plus resume-and-deliver for
 * dormant (done) sessions. A message for a dormant session is enqueued; when
 * `autoResume: 'allow'` the service resumes the session through the agent
 * registry and drains the mailbox into it via the same idle-aware injection
 * the mesh uses. Resumed sessions are left live-idle on purpose — the
 * service never disposes an agent it resumed (see OQ-5: dispose semantics
 * are still under review; auto-sleeping a human's session is worse than
 * leaving it parked).
 * @module dsh-s2s/lifecycle
 */

import { Service, Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type AgentSetup, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { S2sError, type S2sErrorCode } from './error.ts'
import { recordDrainRefusalOutcome } from './ledger-diagnostics.ts'
import { noteLedger, readLedger, type S2sLedger } from './ledger.ts'
import { LEDGER_LIMITS } from './ledger-schema.ts'
import { S2S_MESSAGE_SOURCE } from './source.ts'
import { S2sMailbox, type MailboxEntry } from './mailbox.ts'

/**
 * Marks every lifecycle instance with a value only that instance carries.
 *
 * ★ Object identity is NOT a usable binding test here: cordis hands `ctx.get()`
 * back through a proxy, so `current === instance` is false for a perfectly bound
 * service (measured: `inst === ctx.get('s2sLifecycle')` → false, while a marker
 * read off both sides matched). Reading this marker through the proxy is what
 * makes "is the registered service *this* one" answerable, and that is why
 * `s2s_status` used to print `current=unbound` on a healthy host (issue #3).
 */
export const LIFECYCLE_INSTANCE_MARK = Symbol.for('dsh-s2s.lifecycle.instance')

/**
 * The binding reading for one lookup, without asserting a state it cannot observe.
 *
 * - `bound` — the registered service carries this instance's marker;
 * - `absent` — nothing is registered under the name;
 * - `unknown` — something is registered that is not provably this instance, or the
 *   marker could not be read. Deliberately NOT `unbound`: "we could not prove it"
 *   must never be rendered as "it is not bound" (issue #3).
 * @param current - what `ctx.get('s2sLifecycle')` returned.
 * @param self - this plugin's own lifecycle instance, if it has one.
 */
export function lifecycleBindingVisibility(current: unknown, self: unknown): 'absent' | 'bound' | 'unknown' {
  if (current === undefined || current === null) return 'absent'
  if (self === undefined || self === null) return 'unknown'
  if (current === self) return 'bound'
  try {
    const mine = (self as Record<PropertyKey, unknown>)[LIFECYCLE_INSTANCE_MARK]
    const theirs = (current as Record<PropertyKey, unknown>)[LIFECYCLE_INSTANCE_MARK]
    return mine !== undefined && mine === theirs ? 'bound' : 'unknown'
  } catch {
    // A proxy that refuses the read tells us nothing about the binding.
    return 'unknown'
  }
}

/** Lifecycle knobs. */
export interface LifecycleConfig {
  /** Master switch; the entry plugin only mounts the service when set. */
  readonly enabled?: boolean
  /** Whether a queued message may resume the dormant session (default deny). */
  readonly autoResume?: 'allow' | 'deny'
  /** Mailbox root override; defaults to ~/.dsh/s2s/mailboxes. */
  readonly mailboxDir?: string
  /**
   * How often the fallback retry pass runs (T19). Defaults to
   * `LEDGER_LIMITS.retryIntervalMs`; `0` disables the timer so a spec can drive
   * `retryDue()` with a pinned clock instead of sleeping.
   */
  readonly retryIntervalMs?: number
}

/** A minimal resumed-agent handle (structural; avoids coupling to internals). */
interface ResumedHandle {
  readonly agent: Agent
  readonly dispose?: () => void | Promise<void>
}

/**
 * What the last resume of one session actually composed.
 *
 * The three trace branches in `resumedSetup` write to the **logger**, and a
 * logger is not a durable artifact on this host: the session transcript keeps
 * only `{type,seq,time,data}` records, `~/.dsh` has no host log directory, and
 * the mailbox is empty once a wake drains. An external reviewer therefore had
 * no way to tell "restored its own preset" from "silently got the deployment
 * default" — the information existed only inside the running process.
 *
 * This record is that information, kept where a tool can read it back
 * (`s2s_status`), so the observation survives the call that produced it.
 */
export interface ResumePresetReport {
  /** The preset id recorded for the session, or `undefined` when none was. */
  readonly recorded: string | undefined
  /** The preset id actually mounted. */
  readonly mounted: string
  /** True when `mounted !== recorded` — the default stood in for the record. */
  readonly substituted: boolean
  /** Text of the trace that was emitted, for one-glance comparison. */
  readonly detail: string
}

/** The last resume this process performed for one session. */
export interface ResumeReport {
  readonly sessionId: string
  readonly at: number
  /** `undefined` when the preset service was missing or resolve/mount failed. */
  readonly preset: ResumePresetReport | undefined
  /** Why the preset half is absent, when it is. */
  readonly presetUnavailableReason?: string
}

/**
 * The `setup` runtime contract, which the published type lags.
 *
 * `AgentSetup` declares a single `agentCtx` parameter, but the shipping
 * 0.2.0-rc.2 host hands over the Agent itself as a **second** argument —
 * verified in the deployed bundle (`resources/app.asar`):
 *
 *     setup?.(prepared.agent.ctx, prepared.agent)
 *
 * The context alone is not enough: it is the *unpublished* Agent scope, which
 * carries no scoped Agent, so `agentCtx.get('agent')` yields `undefined`. A
 * setup that reads only the context cannot compose the Agent at all — measured
 * on 0.2.0-rc.2, every dormant wake died with
 * `s2s lifecycle: Agent setup has no scoped Agent`.
 *
 * The second parameter is optional so this stays assignable to `AgentSetup`,
 * which keeps hosts that still pass one argument working.
 */
type ScopedAgentSetup = (agentCtx: Context, agent?: Agent) => void | Promise<void>

/**
 * T30: one refused message, with its per-msgId structured cancel outcome.
 *
 * The lifecycle owns the cancel for refused messages (the `agent/created`
 * bypass has no tools to do it), so `cancelOutcome` is the PROOF of what
 * happened on the ledger — the tools render it verbatim and never cancel
 * again.
 */
export interface S2sRefusedItem {
  readonly msgId: string
  readonly code: S2sErrorCode
  readonly message: string
  /** `cancelled` / `not-cancelled (outcome)` / `cancel-failed: …` / `cancel-unavailable (no ledger)`. */
  readonly cancelOutcome: string
}

/**
 * T30: the result of a delivery whose handover was refused by the target
 * policy. `items` carries EVERY refused msgId with its cancel outcome, so the
 * tools can aggregate honestly instead of printing one fixed line.
 */
export interface S2sRefusedOutcome {
  readonly kind: 'refused'
  /** The policy code (all items share it — one verdict per drain). */
  readonly code: S2sErrorCode
  /** The policy refusal text. */
  readonly message: string
  /** Every refused message, oldest first, each with its cancel outcome. */
  readonly items: readonly S2sRefusedItem[]
}

/**
 * The outcome of `queueForDormant`.
 *
 * `'resumed'` and `'already-live'` are **deliberately distinct** even though both
 * end with the queue handed over. A caller that only knows "handed over" cannot
 * write an honest receipt: the target that was ALREADY live never went through
 * `registry.resume`, so no preset was composed and nothing was woken. Collapsing
 * the two into one value is what made `s2s_resume` print
 * "resumed and the queued message(s) were handed to it" for a session that was
 * live the whole time — I1 (never claim more than happened) at the wording level.
 * There is no state where the union can be narrowed back to two members without
 * re-introducing that overclaim.
 */
export type S2sQueueOutcome = 'queued' | 'resumed' | 'already-live' | S2sRefusedOutcome

/**
 * Resolve the root context across cordis versions.
 *
 * cordis 4.0.x still answers `ctx.root`; cordis 4.2.0 removed that accessor and
 * exports the replacement key as `Context.root`, a symbol. Measured on the dev
 * machine: the host runtime is **4.2.0**, where `ctx.root` is `undefined`,
 * while this package's own dependency resolves **4.0.1**, where `ctx.root`
 * works. A build-time typecheck therefore cannot see the break — 4.0.1's
 * declaration still says `root: this` — and the value only fails at run time.
 *
 * That is exactly how the lifecycle went silently missing on 0.3.0-rc.1: the
 * constructor read `this.ctx.root.on(...)`, threw `Cannot read properties of
 * undefined`, and `s2sLifecycle` was never registered, so `s2s_status` reported
 * `configured=true boundAtApply=false current=absent` while the socket that
 * needs it quietly refused to wake anything.
 *
 * Symbol first (modern), legacy property second (old hosts and test doubles),
 * and a named error last — never a bare `undefined` reaching a property read.
 */
export function resolveRootContext(ctx: Context): Context {
  const symbol = (Context as unknown as { root?: symbol }).root
  const viaSymbol = symbol === undefined
    ? undefined
    : (ctx as unknown as Record<symbol, Context | undefined>)[symbol]
  if (viaSymbol !== undefined) return viaSymbol
  const legacy = (ctx as unknown as { root?: Context }).root
  if (legacy !== undefined) return legacy
  throw new S2sError(
    's2s lifecycle: no root context is reachable — this cordis exposes neither the legacy `ctx.root` nor a `Context.root` symbol, so `agent/created` cannot be observed',
    'S2S_LIFECYCLE',
  )
}

/**
 * The lifecycle service. Mounted only when a `lifecycle` config block is
 * present, so deployments that never target dormant sessions pay nothing.
 */
export class S2sLifecycleService extends Service {
  static inject = ['agents']

  /** How many sessions' resume reports to keep (oldest dropped first). */
  private static readonly RESUME_REPORT_LIMIT = 200

  private readonly config: LifecycleConfig
  private readonly mailbox: S2sMailbox
  /**
   * T30: the target-policy check injected by the tools layer, consulted at
   * EVERY actual handover point — before `registry.resume` in
   * `queueForDormant`, and before `drain` fires from `agent/created` (which
   * bypasses the tools entirely). The verdict is re-read at the handover
   * moment; a refusal keeps the message in the mailbox (it is the user's
   * queue — never silently dropped) and the caller gets `'refused'`.
   */
  private targetPolicyCheck: ((sessionId: string) => Promise<{ code: S2sErrorCode; message: string } | undefined>) | undefined
  /** Resumed handles are kept alive for the process lifetime (see OQ-5). */
  private readonly resumed = new Map<string, ResumedHandle>()
  /**
   * What the last resume composed, per session, for `s2s_status` to read back.
   * Bounded like the mailbox: a wake is rare and this is a diagnostic, so the
   * oldest entry is dropped rather than growing without limit.
   */
  private readonly resumeReports = new Map<string, ResumeReport>()
  private readonly offCreated: () => void
  /**
   * The fallback retry timer (T19). Armed only when `retryIntervalMs > 0`;
   * `unref()`'d so it never keeps the host process alive on its own.
   *
   * Why a timer at all: delivery used to advance only on `agent/created`. A
   * message whose retry became due while its target stayed live had nothing to
   * wake it — the backoff stamp was honoured, the retry simply never happened.
   * That is the "permanently stalled" shape this batch removes, and a clock is
   * what removes it.
   */
  private retryTimer?: ReturnType<typeof setInterval>
  /**
   * What the most recent fallback pass did, for `s2s_status` to read back.
   *
   * T24 already paid for this lesson once: a timer whose effect is unobservable
   * cannot be distinguished from a timer that silently stopped. `skipped` here
   * separates the two situations that a lone timestamp would merge — "the pass
   * ran and there was nothing due" from "the pass ran but the ledger is not open,
   * so due-ness cannot be decided at all". Without that split an inert pass looks
   * healthy.
   */
  private retryStatus: { at: number; skipped?: 'ledger-closed'; sessions: number; drained: number; waited: number } | undefined
  /** Entries skipped because their backoff had not elapsed (T18/T19 diagnostic). */
  private backoffWaits = 0

  constructor(ctx: Context, config: LifecycleConfig = {}) {
    super(ctx, 's2sLifecycle')
    // Unique per instance; read back through cordis's service proxy to answer
    // "is the registered s2sLifecycle this one" (see LIFECYCLE_INSTANCE_MARK).
    Object.defineProperty(this, LIFECYCLE_INSTANCE_MARK, { value: Symbol('s2sLifecycle#instance'), enumerable: false })
    this.config = config
    this.mailbox = new S2sMailbox(config.mailboxDir)
    // A wake can also arrive because someone manually reopened the session;
    // drain on agent creation so the queue clears no matter who resumed.
    this.offCreated = resolveRootContext(this.ctx).on('agent/created', ({ agent }) => {
      void this.drain(String(agent.id)).catch((error: unknown) => {
        this.ctx.logger.warn(`s2s lifecycle: drain failed for ${String(agent.id)}: ${String(error)}`)
      })
      // 0.3 types the listener as returning `Promise<undefined> | undefined`;
      // a bare `void` body is not assignable. Returning undefined keeps the
      // drain fire-and-forget (it is awaited nowhere on purpose).
      return undefined
    })
    this.ctx.effect(() => this.offCreated, 's2sLifecycle.listener')
    // T19 fallback pass. A wake is no longer the only thing that can clear a
    // queue: a message that is merely *backing off* needs something to look again
    // once its delay elapses, and no event marks that moment.
    const retryIntervalMs = config.retryIntervalMs ?? LEDGER_LIMITS.retryIntervalMs
    if (retryIntervalMs > 0) {
      this.retryTimer = setInterval(() => {
        void this.retryDue().catch((error: unknown) => {
          this.ctx.logger.warn('s2s lifecycle: retry pass failed: ' + String(error))
        })
      }, retryIntervalMs)
      this.retryTimer.unref?.()
    }
    // Mirroring the ledger's sweep: dispose through `ctx.effect` so a teardown
    // cannot leave an interval ticking against a disposed service.
    this.ctx.effect(() => () => { if (this.retryTimer !== undefined) clearInterval(this.retryTimer) }, 's2sLifecycle.retryTimer')
  }

  /** Read back the last fallback pass for `s2s_status` (T19). */
  getLastRetryStatus(): { at: number; skipped?: 'ledger-closed'; sessions: number; drained: number; waited: number } | undefined {
    return this.retryStatus
  }

  /**
   * One fallback retry pass (T19).
   *
   * Picks the sessions that actually hold queued entries and drains only those
   * whose agent is live. It deliberately does **not** decide due-ness here: that
   * judgment lives in the ledger (`nextAttemptAt`) and is applied by the mailbox
   * filter, so there is one answer to "is it time yet" rather than two that can
   * disagree.
   *
   * "Fallback" means it wakes **without an event**, not that it scans blindly. A
   * blind pass would take every backed-off entry out of the mailbox every 30 s
   * just to put it back — which both churns the disk and fills the refusal
   * diagnostics with noise that hides real delivery failures.
   */
  async retryDue(now: number = Date.now()): Promise<{ sessions: number; drained: number }> {
    const ledger = this.ctx.get('s2sLedger') as S2sLedger | undefined
    // Ledger unavailable ⇒ due-ness is undecidable, so the pass must not act. It
    // also must not look like "nothing was due": that is why `skipped` is a
    // separate field rather than a zero.
    if (ledger === undefined || !ledger.isOpen) {
      this.retryStatus = { at: now, skipped: 'ledger-closed', sessions: 0, drained: 0, waited: this.backoffWaits }
      return { sessions: 0, drained: 0 }
    }
    const sessions = await this.mailbox.sessionsWithEntries()
    let drained = 0
    for (const sessionId of sessions) {
      // A dormant target cannot receive anything; it is not a failure, and waking
      // it is `autoResume`'s decision, not the retry pass's.
      if (this.ctx.agents.get(SessionId(sessionId)) === undefined) continue
      try {
        // Counted as "drained" only when a hand-over actually happened. Counting
        // sessions *attempted* instead would report 1 for a pass that found every
        // entry still backing off — the pass would look like it did work while
        // delivering nothing, which is the same overclaim I1 forbids on the tool path.
        const result = await this.drain(sessionId)
        if (result.delivered > 0) drained += 1
      } catch (error) {
        this.ctx.logger.warn(`s2s lifecycle: retry drain failed for ${sessionId}: ${String(error)}`)
      }
    }
    this.retryStatus = { at: now, sessions: sessions.length, drained, waited: this.backoffWaits }
    return { sessions: sessions.length, drained }
  }

  /**
   * T30: install the target-policy check, consulted at every handover point.
   *
   * Injected by the tools layer after its own gates, because the policy needs
   * the registry-backed classifier that lives there. `drain()` from
   * `agent/created` bypasses the tools entirely, so without this hook an
   * auto-drain could hand a queued message to a session archived AFTER enqueue
   * — the exact race the review required closed.
   *
   * @param check - returns the refusal for the session, or undefined when the
   *   session is an eligible target.
   */
  setTargetPolicyCheck(check: ((sessionId: string) => Promise<{ code: S2sErrorCode; message: string } | undefined>) | undefined): void {
    this.targetPolicyCheck = check
  }

  /**
   * Queue one message for a (presumed dormant) session and, when allowed,
   * resume it and deliver immediately.
   * @returns `'resumed'` when `registry.resume` actually ran and the queue was
   *   drained now; `'already-live'` when the target needed no resume and the
   *   queue was drained into the existing agent; `'queued'` when the entry waits
   *   in the mailbox. `'resumed'` and `'already-live'` must not be merged: the
   *   first means a wake happened, the second means it did not.
   */
  async queueForDormant(entry: { sessionId: string; from: string; text: string; replyTo?: string; msgId: string; mode?: 'queue' | 'steer'; priority?: 'high' | 'normal' | 'low' }): Promise<S2sQueueOutcome> {
    const record: MailboxEntry = {
      msgId: entry.msgId,
      from: entry.from,
      text: entry.text,
      ...(entry.replyTo === undefined ? {} : { replyTo: entry.replyTo }),
      // Carried through the mailbox so the hand-over at drain time honours the
      // mode the sender chose while the target was still dormant. Without this
      // the choice would be lost exactly on the path that has the longest gap
      // between "sent" and "handed over".
            ...(entry.mode === undefined || entry.mode === 'queue' ? {} : { mode: entry.mode }),
            // Same reason as `mode`: the queue order is decided at drain time,
            // so the sender's priority has to survive on disk. `'normal'` is
            // omitted — it is the documented default and writing it would make
            // every entry differ from the pre-field ones for no reason.
            ...(entry.priority === undefined || entry.priority === 'normal' ? {} : { priority: entry.priority }),
            createdAt: Date.now(),
    }
    await this.mailbox.enqueue(entry.sessionId, record)
    if (this.config.autoResume !== 'allow') return 'queued'
    // Defensive: a live session must never be resumed again (duplicate
    // identity is rejected loud by the registry). But a message for an
    // already-live session (e.g. one a previous s2s resume left live-idle per
    // OQ-5) must still be delivered — drain the queued mailbox instead of
    // stalling it. `s2s_resume` routes live sessions here too, so without this
    // a live target would silently queue with no delivery.
    if (this.ctx.agents.get(SessionId(entry.sessionId)) !== undefined) {
      // Already live: no resume, therefore no `resumedSetup`, therefore no
      // preset decision to report. Saying nothing here is what made an external
      // reviewer see "resumes: none recorded" for a wake that visibly succeeded
      // — the observation existed, it was just not recorded for this path.
      this.rememberResume(entry.sessionId, undefined, 'already live: no resume was performed, so no preset was composed')
      const drained = await this.drain(entry.sessionId)
      // T30: a refused drain means NOTHING was handed over — the tools must not
      // report "Woke/handed". The mailbox and its (now cancelled) rows carry the
      // refusal.
      if (drained.refused.length > 0) return { kind: 'refused', code: drained.refused[0]!.code, message: drained.refused[0]!.message, items: drained.refused }
      // NOT `'resumed'`: nothing was woken here. The old shared value made the
      // tool print "resumed and the queued message(s) were handed to it" for a
      // target that was live before the call — the exact overclaim I1 forbids,
      // and the one `presetUnavailableReason` above already admits in words.
      return 'already-live'
    }
    const registry = this.ctx.agents as typeof this.ctx.agents & {
      resume?: (options: { resumeSessionId: string; setup?: AgentSetup }) => Promise<ResumedHandle>
    }
    if (typeof registry.resume !== 'function') {
      this.ctx.logger.warn('s2s lifecycle: agent registry has no resume capability; message stays queued')
      return 'queued'
    }
    // T30: pre-setup policy gate (BEFORE the async setup read). This is the
    // cheap early-out: a session that is already illegal never pays for the
    // setup read. A SECOND gate runs after the setup await (see below) because
    // archive state can flip across that await; a refusal here cancels the row
    // itself (single cancel ownership — the tools will not cancel again).
    if (this.targetPolicyCheck !== undefined) {
      const refusal = await this.targetPolicyCheck(entry.sessionId)
      if (refusal !== undefined) {
        // Single cancel ownership: this path already enqueued (mailbox.enqueue
        // above) and the tools already recorded the row — cancel it HERE, with
        // the structured outcome carried on the item. Never claim "not queued".
        let cancelOutcome = 'cancel-unavailable (no ledger)'
        const ledger = this.ctx.get('s2sLedger') as S2sLedger | undefined
        if (ledger !== undefined && ledger.isOpen) {
          try {
            const result = await ledger.cancel(entry.msgId, refusal.code + ': ' + refusal.message)
            cancelOutcome = result.outcome === 'cancelled'
              ? 'cancelled'
              : 'not-cancelled (' + result.outcome + (result.outcome === 'not-cancellable' ? ': ' + result.status : '') + ')'
          } catch (error) {
            cancelOutcome = 'cancel-failed: ' + String(error)
          }
        }
        recordDrainRefusalOutcome({ sessionId: entry.sessionId, msgId: entry.msgId, code: refusal.code, cancelOutcome, at: Date.now() })
        this.ctx.logger.warn(`s2s lifecycle: delivery to ${entry.sessionId} refused by target policy (${refusal.code}); message kept in the mailbox, cancel outcome: ${cancelOutcome}`)
        return { kind: 'refused' as const, code: refusal.code, message: refusal.message, items: [{ msgId: entry.msgId, code: refusal.code, message: refusal.message, cancelOutcome }] }
      }
    }
    // A dormant resume through AgentRegistry.resume does NOT run the host's
    // composeAgent, so the resumed Agent gets a fresh scoped world with no
    // preset layer at all (tools and prompt sections silently missing). Pass a
    // setup that reproduces the host's composition. See `resumedSetup`.
    const setup = await this.resumedSetup(entry.sessionId)
    // T30: the policy gate runs HERE — after the async `resumedSetup` read and
    // immediately before `registry.resume` — exactly as the review required.
    // An archive flip inside the setup await is caught by this gate; a flip
    // inside the resume/drain awaits is caught by the per-message gate in
    // `drain()` below. The refusal keeps the message in the mailbox and cancels
    // the recorded row (single cancel ownership; the tools never cancel again).
    if (this.targetPolicyCheck !== undefined) {
      const refusal = await this.targetPolicyCheck(entry.sessionId)
      if (refusal !== undefined) {
        let cancelOutcome = 'cancel-unavailable (no ledger)'
        const ledger = this.ctx.get('s2sLedger') as S2sLedger | undefined
        if (ledger !== undefined && ledger.isOpen) {
          try {
            const result = await ledger.cancel(entry.msgId, refusal.code + ': ' + refusal.message)
            cancelOutcome = result.outcome === 'cancelled'
              ? 'cancelled'
              : 'not-cancelled (' + result.outcome + (result.outcome === 'not-cancellable' ? ': ' + result.status : '') + ')'
          } catch (error) {
            cancelOutcome = 'cancel-failed: ' + String(error)
          }
        }
        recordDrainRefusalOutcome({ sessionId: entry.sessionId, msgId: entry.msgId, code: refusal.code, cancelOutcome, at: Date.now() })
        this.ctx.logger.warn(`s2s lifecycle: delivery to ${entry.sessionId} refused by target policy (${refusal.code}) after setup, before resume; cancel outcome: ${cancelOutcome}`)
        return { kind: 'refused' as const, code: refusal.code, message: refusal.message, items: [{ msgId: entry.msgId, code: refusal.code, message: refusal.message, cancelOutcome }] }
      }
    }
    const handle = await registry.resume({
      resumeSessionId: entry.sessionId,
      ...(setup === undefined ? {} : { setup: setup }),
    })
    this.resumed.set(entry.sessionId, handle)
    const drained = await this.drain(entry.sessionId)
    // T30: the resume-path drain can also be refused (the archive flipped
    // between the pre-resume gate and this drain). Nothing was handed over, so
    // the caller must not report a wake — same rule as the already-live branch.
    if (drained.refused.length > 0) return { kind: 'refused' as const, code: drained.refused[0]!.code, message: drained.refused[0]!.message, items: drained.refused }
    return 'resumed'
  }

  /**
   * Build the pre-publication `setup` for a resumed Agent, mirroring the host's
   * `ApiSessionAgentController.composeAgent` (`packages/api/session-controller`).
   *
   * Why this exists: `AgentRegistry.resume` mints a fresh scoped world and only
   * the caller's `setup` populates it. The web host supplies its own for
   * GUI-driven resumes; a dormant wake from here has no such caller, so without
   * this the Agent comes up with **no preset**: ~26 preset-registered tools and
   * their prompt sections vanish while the session stays alive and answers
   * normally — a silent, hard-to-notice degradation.
   *
   * The preset id is read from the **`agentPreset` Session projection**, the
   * same source the host uses, and never from the creation-time header alone:
   * a session may switch presets while still blank.
   *
   * @param sessionId - the dormant session being resumed.
   * @returns the setup callback, or `undefined` when it cannot be composed
   *   (no preset service, or the session cannot be observed) — in which case
   *   the caller resumes exactly as before rather than failing the delivery.
   *
   * **This is a MIRROR, not a reuse, and it has an exit condition.** It cannot
   * call the host's `composeAgent` because the controller that owns it is a
   * `private` field (`session-controller/src/index.ts`), so there is no
   * injectable service for it. `composeAgent` itself is already `public`; the
   * host only needs to expose that instance (a one-line `provide` plus a type
   * declaration, not a refactor). **If the host exposes it, delete this method
   * and call the host's implementation** — two copies drift silently, since
   * nothing here fails to compile when `composeAgent` changes.
   */
  private async resumedSetup(sessionId: string): Promise<ScopedAgentSetup | undefined> {
    const presets = this.ctx.get('agentPresets') as
      | { resolve(id?: string): Promise<{ id: string }>; mount(agentCtx: Context, id?: string): Promise<unknown> }
      | undefined
    if (presets === undefined) {
      // Mirror the host exactly: with no preset service it still supplies a
      // setup, just without the mount (`composeAgent`: `return { setup: (agentCtx)
      // => { this.installSelection(agentCtx) } }`). Returning no setup at all
      // would ALSO drop the model-selection binding and reintroduce the
      // unbound-`{{model}}` failure this code originally existed to fix.
      // G9: the fallback announces itself — the preset layer will be missing.
      this.ctx.logger.warn(
        's2s lifecycle: no `agentPresets` service in this composition — the resumed session will NOT get its preset '
        + 'layer (tools and prompt sections may be missing). Resuming anyway; install the presets plugin to fix this.',
      )
      this.rememberResume(sessionId, undefined, 'no `agentPresets` service in this composition')
      return async (agentCtx: Context, agent?: Agent) => { this.installSelection(agentCtx, agent) }
    }
    let presetId: string | undefined
    try {
      const query = this.ctx.get('sessionQuery') as
        | { observeSession(id: SessionId): Promise<{ projections?: { values: { agentPreset?: string | null } } }> }
        | undefined
      if (query !== undefined) {
        const observation = await query.observeSession(SessionId(sessionId))
        presetId = observation.projections?.values.agentPreset ?? undefined
      }
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `s2s lifecycle: could not observe "${sessionId}" to resolve its agent preset (${String(error)}); `
        + 'falling back to the deployment default preset.',
      )
    }
    try {
      const resolvedId = (await presets.resolve(presetId)).id
      // G9: make the preset a resumed session actually gets **observable**.
      // Which preset was mounted is otherwise invisible in every artifact — the
      // transcript records the *permission* preset, not the agent preset — so
      // "restored the session's own preset" and "got the deployment default"
      // look identical. An adversarial review of wake fidelity (G8) flagged
      // exactly this: the layer's presence was provable, its identity was not.
      // The three branches below are the whole discriminator; the happy path is
      // traced at `info` so that "no substitution happened" is a positive
      // record rather than an argument from silence.
      if (presetId === undefined) {
        this.ctx.logger.warn(
          `s2s lifecycle: "${sessionId}" has no recorded agent preset — resuming with the deployment default `
          + `"${resolvedId}". Its tool set and prompt sections may differ from how it was created.`,
        )
      } else if (resolvedId !== presetId) {
        this.ctx.logger.warn(
          `s2s lifecycle: the agent preset "${presetId}" recorded for "${sessionId}" resolved to "${resolvedId}" `
          + '(not the recorded preset) — the session resumes with a SUBSTITUTED preset.',
        )
      } else {
        this.ctx.logger.info(
          `s2s lifecycle: resuming "${sessionId}" with its recorded agent preset "${resolvedId}".`,
        )
      }
      // Same discriminator, in a form that outlives the process: the logger
      // above is unreadable after the fact on this host, so `s2s_status` reads
      // this instead.
      this.rememberResume(sessionId, {
        recorded: presetId,
        mounted: resolvedId,
        substituted: presetId !== undefined && resolvedId !== presetId,
        detail: presetId === undefined
          ? `no recorded preset; mounted the deployment default "${resolvedId}"`
          : resolvedId !== presetId
            ? `recorded "${presetId}" but mounted "${resolvedId}" (substituted)`
            : `mounted its recorded preset "${resolvedId}"`,
      })
      return async (agentCtx: Context, agent?: Agent) => {
        this.installSelection(agentCtx, agent)
        await presets.mount(agentCtx, resolvedId)
      }
    } catch (error: unknown) {
      // Preset lookup/mount failed: keep the model-selection half rather than
      // handing back no setup at all, and make the loss loud (G9).
      this.ctx.logger.warn(
        `s2s lifecycle: could not resolve/mount preset for "${sessionId}" (${String(error)}); `
        + 'the session resumes WITHOUT its preset layer.',
      )
      return async (agentCtx: Context, agent?: Agent) => { this.installSelection(agentCtx, agent) }
    }
  }

  /**
   * Record what the last resume composed, for `s2s_status` to read back later.
   *
   * This exists because the trace it mirrors goes to the logger, and a logger
   * leaves nothing an outside reader can inspect on this host. Keeping it here
   * — next to the resume that produced it — is what turns "the layer was
   * present" into "the layer was *this* preset", which is exactly the question
   * an adversarial review could not answer.
   *
   * @param sessionId - the session that was resumed.
   * @param preset - the preset outcome, or `undefined` when none applied.
   * @param unavailableReason - why the preset half is missing, when it is.
   */
  private rememberResume(sessionId: string, preset: ResumePresetReport | undefined, unavailableReason?: string): void {
    // Bounded like the mailbox: wakes are rare and this is diagnostic state, so
    // drop the oldest rather than growing without limit.
    if (this.resumeReports.size >= S2sLifecycleService.RESUME_REPORT_LIMIT) {
      const oldest = this.resumeReports.keys().next()
      if (oldest.done !== true) this.resumeReports.delete(oldest.value)
    }
    this.resumeReports.set(sessionId, {
      sessionId,
      at: Date.now(),
      preset,
      ...(unavailableReason === undefined ? {} : { presetUnavailableReason: unavailableReason }),
    })
  }

  /** The last resume report for one session, or `undefined` if never resumed. */
  resumeReport(sessionId: string): ResumeReport | undefined {
    return this.resumeReports.get(sessionId)
  }

  /** Every resume report still remembered, newest first. */
  resumeReports_(): ResumeReport[] {
    return [...this.resumeReports.values()].sort((a, b) => b.at - a.at)
  }

  /**
   * Install the Session-local model selection that the host installs during
   * preset setup. Kept as the single place that does this (the host's
   * `selectionFor` mirrors it): before, this ran *in addition to* the missing
   * preset mount, which is what made the degradation lopsided.
   *
   * @param agentCtx - the Agent's scoped context, valid only inside `setup`.
   * @param agent - the Agent the host passes as `setup`'s second argument; the
   *   scope alone is not enough, because it is still unpublished and therefore
   *   has no scoped Agent to read.
   */
  private installSelection(agentCtx: Context, agent: Agent | undefined): void {
    // The order matters: take the host's explicit second argument first (that is
    // the 0.2.0-rc.2 contract), and only then fall back to the scope, which
    // keeps hosts that call `setup(agentCtx)` alone working.
    //
    // The fallback is `ctx.get`, NOT a property read: cordis resolves
    // `ctx.<service>` through a proxy that **throws** `cannot get property
    // "agent" without inject` for a service the context did not declare, so a
    // defensive `=== undefined` check never runs — reading the property is
    // itself the failure. `ctx.get` is the only correct probe for an optional
    // seam.
    //
    // Measured on the desktop host (0.2.0-rc.2): the property read threw
    // `Error: cannot get property "agent" without inject`, and after switching
    // to `ctx.get` the read simply found nothing (this throw) — because the
    // scope handed to `setup` is unprepared. Hence the second argument.
    const scoped = agent ?? (agentCtx.get('agent') as Agent | undefined)
    // Fail loud, exactly as the host does: a setup that cannot see its scoped
    // Agent is a broken composition, not a case to pass over. Silent return here
    // would let a half-composed Agent be published — the same class of defect as
    // the missing preset layer (G9: no silent degradation).
    if (scoped === undefined) throw new S2sError('s2s lifecycle: Agent setup has no scoped Agent', 'S2S_LIFECYCLE')
    let picked: ModelSelection | undefined
    const selection = {
      get current() {
        if (picked !== undefined) return picked
        const logged = scoped.session.requestHeader()?.config
        if (logged === undefined) return undefined
        return {
          provider: logged.provider,
          model: logged.model,
          ...(logged.reasoningEffort === undefined ? {} : { reasoningEffort: logged.reasoningEffort }),
        }
      },
      set current(next: ModelSelection | undefined) {
        picked = next
      },
      assembled: undefined,
    }
    // The Agent's own scope, not the composition scope: the selection is
    // Agent-scoped, and the two are the same object in the host's own call.
    //
    // ★ 0.3 changed this function's MEANING, not just its signature: in 0.1/0.2
    // `installModelSelection(ctx, selection)` installed the selection itself
    // (that is the "missing preset mount" repair — see above); in 0.3 it takes
    // only `(agentCtx)` and installs a model-SWITCH NOTICE listener, while the
    // selection now lives in `AgentModel` over the session's `modelSelection`
    // projection.
    //
    // We therefore keep calling with both arguments and let the host decide: on
    // 0.3 the extra argument is simply ignored (and the preset layer already
    // mounted the selection — measured `mounted its recorded preset "ptc"`), on
    // 0.1/0.2 it is the thing that repairs the missing mount. The cast exists
    // ONLY because the 0.3 typings dropped the second parameter; dispatching on
    // `Function#length` was tried and rejected — a `vi.fn()` mock reports 0, so
    // the shape test misclassified hosts and broke the reset-path tests.
    const install = installModelSelection as unknown as (ctx: Context, selection?: unknown) => unknown
    install(scoped.ctx, selection)
  }

  /**
   * Drain the mailbox into the live agent for one session. Delivered via
   * follow-up turn when idle, plain context injection when busy (same
   * idle-aware shape as mesh inbound). Public: tests and the resume tool
   * path call it directly after a wake.
   */
  async drain(sessionId: string): Promise<{ delivered: number; refused: Array<{ msgId: string; code: S2sErrorCode; message: string; cancelOutcome: string }> }> {
    // The queued mailbox is the ONLY place this plugin can still order or
    // retract a message: once `drain` hands an entry over it lives in the
    // host's inbox, whose order and contents are the host's business.
    // These two thin wrappers keep the mailbox itself private.
    return this.drainInner(sessionId)
  }

  /** Non-destructive view of one session's queued entries (priority + age). */
  async queuedFor(sessionId: string): Promise<MailboxEntry[]> {
    return this.mailbox.peek(sessionId)
  }

  /**
   * Remove one queued entry. `true` means a file existed and is now gone; the
   * ledger row is the caller's business, because only the caller knows whether
   * this is a sender withdraw or a recipient discard.
   */
  async withdrawQueued(sessionId: string, msgId: string): Promise<boolean> {
    return this.mailbox.remove(sessionId, msgId)
  }

  private async drainInner(sessionId: string): Promise<{ delivered: number; refused: Array<{ msgId: string; code: S2sErrorCode; message: string; cancelOutcome: string }> }> {
    const agent = this.ctx.agents.get(SessionId(sessionId))
    if (agent === undefined) return { delivered: 0, refused: [] }
    const ledger = this.ctx.get('s2sLedger') as S2sLedger | undefined
    // T30: the LAST gate before followup/inject. This covers every drain entry
    // point — the resume path above, the already-live branch, and the
    // `agent/created` auto-drain (which bypasses the tools entirely, so without
    // this check a manually reopened session would receive queued messages
    // without any target-policy evaluation).
    //
    // The refusal accounting is per REAL msgId (review blocker: a placeholder
    // id leaves ghost rows). The mailbox is PEEKED non-destructively first, so
    // every queued msgId is known; a refusal then cancels each corresponding
    // ledger row WITH the refusal reason while KEEPING the mailbox intact — no
    // retryable ghost work, and nothing is silently dropped.
    if (this.targetPolicyCheck !== undefined) {
      const refusal = await this.targetPolicyCheck(sessionId)
      if (refusal !== undefined) {
        const queued = await this.mailbox.peek(sessionId)
        // T30: SINGLE cancel ownership — the lifecycle owns the cancel for
        // refused messages (the agent/created bypass has no tools to do it), and
        // each msgId's STRUCTURED cancel outcome is carried back on the refusal
        // item. The tools' refused branch renders these verbatim and never
        // cancels again — a second cancel of an already-cancelled row reports
        // `not-cancellable`, which read as "not-cancelled" and misreported a
        // successful refusal (review blocker: 双重 cancel).
        const refused: Array<{ msgId: string; code: S2sErrorCode; message: string; cancelOutcome: string }> = []
        for (const entry of queued) {
          let cancelOutcome = 'cancel-unavailable (no ledger)'
          if (ledger !== undefined && ledger.isOpen) {
            try {
              const result = await ledger.cancel(entry.msgId, refusal.code + ': ' + refusal.message)
              cancelOutcome = result.outcome === 'cancelled'
                ? 'cancelled'
                : 'not-cancelled (' + result.outcome + (result.outcome === 'not-cancellable' ? ': ' + result.status : '') + ')'
            } catch (error) {
              cancelOutcome = 'cancel-failed: ' + String(error)
              this.ctx.logger.warn(`s2s lifecycle: cancel failed for refused message ${entry.msgId}: ${String(error)}`)
            }
          }
          refused.push({ msgId: entry.msgId, code: refusal.code, message: refusal.message, cancelOutcome })
          recordDrainRefusalOutcome({ sessionId, msgId: entry.msgId, code: refusal.code, cancelOutcome, at: Date.now() })
        }
        this.ctx.logger.warn(`s2s lifecycle: drain to ${sessionId} refused by target policy (${refusal.code}); ${queued.length} message(s) kept in the mailbox`)
        return { delivered: 0, refused }
      }
    }
    // T6b: the row for a dormant message was created by the caller
    // (`s2s_message` records before dispatch) and stayed `queued` for the whole
    // wake, so a status query could not tell a delivered wake from a stuck one.
    // The handover below **is** the dormant path's `inboxed` moment — the same
    // meaning the live path gives it in `broker.deliver`'s non-`absent` branch
    // (`tools.ts`). Resolved once per drain; the ledger is optional.
    // (`ledger` was resolved at the top of this function — the T30 gate shares it.)
    // T19: decide BEFORE taking. `keep` is asked per entry, and a retry that is not
    // due yet is left in the mailbox rather than taken and re-enqueued. That
    // difference is not stylistic: `drain` deletes each file as it reads it, so
    // "take then put back" has a crash window in which the message exists in
    // neither place — and `recoverInterrupted()` repairs only `delivering` rows, so
    // nothing would ever look for it again. That is the permanently-stalled shape
    // this batch removes, and it would have recurred on every backoff interval.
    //
    // When the ledger cannot answer (absent, unopened, or the read failed),
    // `readLedger` returns undefined and the entry is taken: bookkeeping must not
    // outrank delivery (T6b), and `readLedger` has already left the trace (G9).
    const dueAt = Date.now()
    const entries = await this.mailbox.drain(sessionId, {
      keep: async (candidate) => {
        if (ledger === undefined || !ledger.isOpen) return true
        const due = await readLedger(ledger, 'isDue', () => ledger!.isDue(candidate.msgId, dueAt))
        if (due === undefined) return true
        if (!due) this.backoffWaits += 1
        return due
      },
    })
    let delivered = 0
    /**
     * T30: entries refused AT the handover. The lifecycle owns the cancel for
     * each (single ownership — the tools never cancel these again), and each
     * refusal carries its STRUCTURED cancel outcome back to the caller.
     */
    const refused: Array<{ msgId: string; code: S2sErrorCode; message: string; cancelOutcome: string }> = []
    for (const entry of entries) {
      // T30 per-message gate: the archive state is read fresh per entry — this
      // is the last moment before followup/inject.
      if (this.targetPolicyCheck !== undefined) {
        const refusal = await this.targetPolicyCheck(sessionId)
        if (refusal !== undefined) {
          // Keep the user's queue: re-enqueue (the drain read was destructive)
          // so nothing is silently dropped.
          await this.mailbox.enqueue(sessionId, entry)
          let cancelOutcome = 'cancel-unavailable (no ledger)'
          if (ledger !== undefined && ledger.isOpen) {
            try {
              const result = await ledger.cancel(entry.msgId, refusal.code + ': ' + refusal.message)
              cancelOutcome = result.outcome === 'cancelled'
                ? 'cancelled'
                : 'not-cancelled (' + result.outcome + (result.outcome === 'not-cancellable' ? ': ' + result.status : '') + ')'
            } catch (error) {
              cancelOutcome = 'cancel-failed: ' + String(error)
              this.ctx.logger.warn(`s2s lifecycle: cancel failed for refused message ${entry.msgId}: ${String(error)}`)
            }
          }
          refused.push({ msgId: entry.msgId, code: refusal.code, message: refusal.message, cancelOutcome })
          recordDrainRefusalOutcome({ sessionId, msgId: entry.msgId, code: refusal.code, cancelOutcome, at: Date.now() })
          this.ctx.logger.warn(`s2s lifecycle: message ${entry.msgId} to ${sessionId} refused by target policy (${refusal.code}); re-queued, cancel outcome: ${cancelOutcome}`)
          continue
        }
      }
      // Same `msgId=` header as the broker's live path: the ledger derives
      // `landed` by finding this token in the target's session log, so both
      // delivery paths must emit it or dormant deliveries can never land.
      const header = `[s2s-lifecycle message] msgId=${entry.msgId} from=${entry.from} queued-at=${new Date(entry.createdAt).toISOString()} replyTo=${entry.replyTo ?? '-'}`
      // ★ The priority has to be visible HERE or it is invisible where it
      // matters: this is the dormant path, the only one whose order priority
      // actually decides. Second line, for the same reason as the broker's live
      // path — the header is parsed positionally elsewhere in this repo.
      const text = entry.priority === undefined || entry.priority === 'normal'
        ? `${header}
${entry.text}`
        : `${header}
[s2s-priority] ${entry.priority}
${entry.text}`
      const userMessage = createUserMessage({
        content: [{ type: 'text', text }],
        source: S2S_MESSAGE_SOURCE,
      })
      // §12.3 gate on the dormant path, same rules as the live one: ask the ledger
      // whether this attempt may hand the message over. `undefined` means the ledger
      // could not answer — absent, unopened, or the call failed — and `readLedger`
      // already left the trace; delivery then proceeds, because bookkeeping must
      // never outrank delivery (T6b), which is exactly why this is not a hard gate.
      const claim = await readLedger(ledger, 'claimDelivery', () => ledger!.claimDelivery(entry.msgId))
      if (claim !== undefined && claim.decision === 'refuse') {
        // Two kinds of refusal, and they need OPPOSITE handling.
        //
        // `in-flight` is TEMPORARY: another attempt currently owns the row. It will
        // either succeed (the row becomes `inboxed`, so the next claim reports
        // `delivered` and that is dropped) or fail (the row is rolled back to `queued`,
        // so the next claim reports `claimed` and the message goes out). Either way the
        // state advances, so the message is put BACK in the queue.
        //
        // The other four are PERMANENT — `terminal`, `delivered`, `not-queued`,
        // `cas-lost` — that state will not change by itself, so re-queueing would
        // repeat the same refusal on every drain. Those are dropped, visibly rather
        // than silently (G9): the drain reports the refusal and `s2s_status` reads the
        // outcome back.
        //
        // An earlier revision of this comment said re-queueing would "loop forever",
        // full stop. That held for four of the five reasons and was false for
        // `in-flight` — the exact absolute-quantifier mistake that the sibling comment
        // on `claimDelivery` warns about, made in the batch that wrote the warning.
        if (claim.reason === 'in-flight' || claim.reason === 'backoff') {
          // `backoff` is temporary for the same reason `in-flight` is: it names a
          // condition that ends by itself. It should not reach here at all — the
          // mailbox filter already leaves a not-yet-due entry on disk — so this is a
          // safety net for the window where the ledger's answer changes between the
          // filter and the claim. Re-queuing is right there, and it does re-open the
          // take/rewrite crash window, which is exactly why the filter, not this
          // branch, is the primary path.
          const requeued = claim.reason === 'in-flight'
            ? 'requeued: another attempt currently holds the row (temporary refusal)'
            : 'requeued: the retry backoff had not elapsed (temporary refusal)'
          refused.push({ msgId: entry.msgId, code: 'S2S_LEDGER', message: requeued, cancelOutcome: requeued })
          recordDrainRefusalOutcome({ sessionId, msgId: entry.msgId, code: 'S2S_LEDGER', cancelOutcome: requeued, at: Date.now() })
          await this.mailbox.enqueue(sessionId, entry)
          continue
        }
        const dropped = 'dropped: ledger refused delivery (' + claim.reason + ')'
        refused.push({ msgId: entry.msgId, code: 'S2S_LEDGER', message: 'the ledger refused delivery (' + claim.reason + ')', cancelOutcome: dropped })
        recordDrainRefusalOutcome({ sessionId, msgId: entry.msgId, code: 'S2S_LEDGER', cancelOutcome: dropped, at: Date.now() })
        this.ctx.logger.warn(`s2s lifecycle: message ${entry.msgId} to ${sessionId} ${dropped}`)
        continue
      }
      try {
        // Same rule as the live path (broker.deliver): a busy target is only
        // injected when the SENDER asked to steer. The default is a follow-up
        // turn, which wakes the driver and therefore cannot be silently lost.
        const inject = agent.status !== 'idle' && (entry.mode ?? 'queue') === 'steer'
        if (inject) agent.inject(userMessage)
        else agent.followup(userMessage)
      } catch (error) {
        // The claim succeeded, so the row is now sitting in `delivering`. If the
        // hand-over throws and the row is left there, it waits for the next process
        // start to be repaired — "cannot be delivered now" silently becomes "retried
        // only after a restart". Roll it back, then let the original error propagate.
        await readLedger(ledger, 'markAttemptFailed', () => ledger!.markAttemptFailed(
          entry.msgId,
          'dormant hand-over threw: ' + (error instanceof Error ? error.message : String(error)),
        ))
        throw error
      }
      // Guarded, like the live path: bookkeeping never outranks delivery (an
      // unopened ledger must not abort the drain), and the loss stays loud (G9).
      await noteLedger(ledger, 'markInboxed', () => ledger!.markInboxed(entry.msgId, sessionId))
      delivered++
    }
    if (refused.length > 0) {
      this.ctx.logger.warn(`s2s lifecycle: ${refused.length} message(s) to ${sessionId} refused by target policy and re-queued; cancel outcomes are carried on each refusal item`)
    }
    return { delivered, refused }
  }

  /** Queued message count for one session (tool-facing). */
  async queuedCount(sessionId: string): Promise<number> {
    return this.mailbox.count(sessionId)
  }

  /** Reject unsafe ids early so tools can report a clean error. */
  static assertSafeSessionId(sessionId: string): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) {
      throw new S2sError(`s2s lifecycle: unsafe session id ${JSON.stringify(sessionId)}`, 'S2S_LIFECYCLE')
    }
  }
}
