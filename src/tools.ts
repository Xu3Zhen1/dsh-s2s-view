/**
 * Model-facing s2s tools: peers (live), sessions (all w/ titles), message
 * (send / wake), resume (explicit wake), history (durable, multi-source),
 * status (self-report), reconcile (advance tracked rows against a log).
 * @module dsh-s2s/tools
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { S2sBroker } from './broker.ts'
import { normalizeDeliveryMode, REQUIRED_AGENT_CAPABILITIES, S2S_DELIVERY_MODES } from './broker.ts'
import type { S2sDiscoveryService, S2sResolveResult, S2sSessionInfo } from './discovery.ts'
import { lifecycleBindingVisibility, S2sLifecycleService, type S2sRefusedOutcome } from './lifecycle.ts'
import { entryPriority } from './mailbox.ts'
import { S2sBoard, isBoardRefusal } from './board.ts'
import { batchProgress, batchReadiness, batchTopic, MAX_BATCH_MEMBERS } from './batch.ts'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { S2sBudget, S2sThreadEntry } from './budget.ts'
import type { S2sScheduleService } from './schedule.ts'
import { noteLedger, readLedger, type S2sLedger } from './ledger.ts'
import { LEDGER_LIMITS } from './ledger-schema.ts'
import { S2sError, type S2sErrorCode } from './error.ts'
import type { S2sArchiveFilterState, S2sTargetClass } from './discovery.ts'
import type { S2sLatestOfResult } from './discovery.ts'
import { readHistory } from './history.ts'
import { describeSessionActivity, type SessionQueryLike } from './activity.ts'
import { computeExpectationStatus, describeBoardHistory, describeExpectation, describeNotificationLine, linkDecision } from './expectations.ts'
import { projectionStatus } from './projection-read.ts'
import { findSuccessor, normalizeSessionId } from './continuation.ts'
import { ledgerDiagnostics, readClampedNextAttempts, readDrainRefusalOutcomes, readSelfCheckSkipped, recordFirstS2sToolCall, recordProbe, recordSelfCheckSkipped, recordSelfRefusalCancelFailure } from './ledger-diagnostics.ts'

function textRender(_args: object, value: { text: string }): ContentBlock[] {
  return [{ type: 'text', text: value.text }]
}

/**
 * ★ Re-judge a hand-over soon after it happens (2026-12-04).
 *
 * A row stays `inboxed` until something calls `reconcile()`. The only automatic
 * triggers were the hourly sweep (`sweepIntervalMs` = 1 h) and a manual
 * `s2s_reconcile`, so a message that reached the target's log seconds after
 * delivery kept reading as `inboxed` — which, from outside, is exactly what
 * "the messages are queueing AGAIN" looks like.
 *
 * Measured on gochat, 2026-12-04: 8 rows targeted at `1696f9ef` were ALREADY in
 * that session's log; one manual reconcile advanced 7 of them to `landed` on the
 * spot (`log=readable (106 deliver(ies) visible)`), and 1/1 for `8427f425`.
 * Nothing was stuck — the ledger had simply not re-judged.
 *
 * The fix is aimed at the target we just handed something to, not at sweeping
 * more often: a sweep walks every known target for zombies, which is the wrong
 * instrument for "confirm this one delivery". Failures are swallowed on purpose
 * — the hourly sweep is the fallback, and a background refresh must never be
 * able to fail a receipt.
 */
const REJUDGE_DELAY_MS = 8_000

/**
 * How many continuation hops a single send may follow (2026-12-04).
 *
 * Chained continuations are real (`A -> A1 -> A2`), so one hop is not enough.
 * The cap bounds the work, and the caller's visited set makes a cycle terminate
 * even earlier: a record that points back at a session already walked stops the
 * loop instead of delivering into a round trip.
 */
const CONTINUATION_FOLLOW_LIMIT = 8

/** The "resolved successfully" arm — the only shape the follow walk can start from. */
type S2sOkResolve = Extract<S2sResolveResult, { kind: 'ok' }>

/**
 * Walk `dormant -> recorded successor -> …` until the target is live, the chain
 * ends, or the hop cap is reached.
 *
 * Why a shared helper rather than inline (2026-12-05): the first version lived
 * only inside `s2s_message`, so `s2s_resume` on a continued session still woke
 * the RETIRED one — bringing a session back that the user had already replaced,
 * and leaving two live branches doing the same work. That is strictly worse than
 * queueing on it. Both tools now take the same walk.
 *
 * Every stop condition says something in `note`, because each is a different
 * fact and silence would read as "the chain ended here":
 * - `pending`   — a continuation is in progress; the successor may not exist yet
 * - `unavailable` — the question could not be asked at all
 * - `none`      — it really was not continued (the only SILENT case, and the
 *                 only one where silence is accurate)
 * - not ok      — a successor is recorded but cannot be resolved in this corpus
 * - loop        — the records point back at a session already walked
 * - cap         — still dormant after the hop limit, so there may be more
 */
async function followContinuation(
  initial: S2sOkResolve,
  resolve: (name?: string, id?: string) => Promise<S2sResolveResult | { kind: 'err', reason: string }>,
  verb: string,
): Promise<{ target: S2sOkResolve, note: string }> {
  let target = initial
  let note = ''
  const visited = new Set<string>([normalizeSessionId(target.sessionId)])
  let hops = 0
  while (target.state === 'dormant' && hops < CONTINUATION_FOLLOW_LIMIT) {
    const successor = findSuccessor(target.sessionId)
    if (successor.kind === 'pending') {
      note += ' Note: a continuation of "' + labelOf(target) + '" is IN PROGRESS, so its successor may not exist yet.'
      break
    }
    if (successor.kind === 'unavailable') {
      note += ' Note: whether "' + labelOf(target) + '" was continued could NOT be checked (' + successor.reason + ').'
      break
    }
    if (successor.kind !== 'done') break
    if (visited.has(normalizeSessionId(successor.successorId))) {
      note += ' Note: the continuation records loop back to ' + successor.successorId + ', which this walk already visited — stopped there rather than bounce between the two.'
      break
    }
    const next = await resolve(undefined, successor.successorId)
    if (next.kind !== 'ok') {
      note += ' "' + labelOf(target) + '" was continued into ' + successor.successorId
        + ', but that session could not be resolved here (' + next.kind + ').'
      break
    }
    note += ' "' + labelOf(target) + '" was continued into "' + labelOf(next) + '" — ' + verb + '.'
    visited.add(normalizeSessionId(next.sessionId))
    target = next
    hops += 1
  }
  if (target.state === 'dormant' && hops >= CONTINUATION_FOLLOW_LIMIT) {
    note += ' Note: stopped after ' + CONTINUATION_FOLLOW_LIMIT
      + ' continuation hops with the target still dormant — there may be a newer session beyond this chain.'
  }
  return { target, note }
}
function scheduleRejudge(ledger: S2sLedger | undefined, sessionId: string): void {
  if (ledger === undefined) return
  const timer = setTimeout(function() {
    void ledger.reconcile(sessionId, { useCache: false }).catch(function() { /* the sweep retries */ })
  }, REJUDGE_DELAY_MS)
  // A test process, and a host that exits, must not be held open by this timer.
  // When it never fires, the hourly sweep still re-judges the row.
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

const OUTPUT = {
  schema: { type: 'object' as const, additionalProperties: false as const, properties: { text: { type: 'string' as const, required: true as const } } },
  render: textRender,
}

function labelOf(r: Extract<S2sResolveResult, { kind: 'ok' }>): string {
  return r.title ?? r.sessionId
}

/**
 * How a resolution found its target, rendered for the receipt.
 *
 * The ruling requires the receipt to distinguish these: two of them are
 * fallbacks, and a caller that asked for an exact title must be able to tell
 * whether it got the exact session or an approximation. Returns `''` for an
 * exact hit so the common case stays uncluttered, and an explicit phrase
 * otherwise.
 *
 * @param r - a successful resolution.
 */
function matchNoteOf(r: Extract<S2sResolveResult, { kind: 'ok' }>): string {
  if (r.matchedBy === 'title-prefix') {
    return ' [matched by TITLE PREFIX, not exact — actual title: "' + (r.title ?? '(untitled)') + '"]'
  }
  if (r.matchedBy === 'id-prefix') {
    return ' [matched by ID PREFIX — full id: ' + r.sessionId + ']'
  }
  return ''
}

/**
 * Short display form of a session id.
 *
 * A real session id is the full `session-<uuid>` string — that exact form is
 * what `ctx.agents.get(SessionId(...))`, the mailbox path, and
 * `registry.resume({ resumeSessionId })` all require, so it is never rewritten.
 * For display we drop the `session-` container prefix first: slicing the raw
 * string would show `session-` for every titled session (the uuid starts at
 * offset 8), which is what a display bug looked like.
 *
 * @param sessionId - the canonical, prefixed session id.
 * @returns the first 8 characters of the uuid part.
 */
function shortId(sessionId: string): string {
  return sessionId.replace(/^session-/, '').slice(0, 8)
}

function describeCandidates(cands: { title?: string; sessionId: string; state: string; workspaceDir: string }[]): string[] {
  return cands.map(function(c) { return '- ' + (c.title ?? '(untitled)') + ' [' + shortId(c.sessionId) + '] ' + c.state + ' ws=' + c.workspaceDir })
}

function displayResolve(resolved: Extract<S2sResolveResult, { kind: 'not-found' | 'ambiguous' }>): string {
  if (resolved.kind === 'not-found') {
    const lines = resolved.candidates.length === 0 ? ['No sessions match.'] : describeCandidates(resolved.candidates)
    // Item ⑤: never print the whole corpus. Say how much was left out so the
    // reader knows the list is a suggestion, not the complete set — a truncated
    // list presented as complete is its own kind of overclaim.
    const hidden = (resolved.totalCandidates ?? resolved.candidates.length) - resolved.candidates.length
    if (hidden > 0) lines.push('… and ' + hidden + ' more (use s2s_sessions to list all)')
    return 'No session named "' + resolved.name + '" (a rename becomes visible after the next title checkpoint; list actual names with s2s_sessions). Names must match EXACTLY or be a unique TITLE PREFIX.\n' + lines.join('\n')
  }
  return 'Multiple sessions named "' + resolved.name + '". Disambiguate with session_id:\n' + resolved.candidates.map(function(c) { return '- ' + c.sessionId + ' (' + c.workspaceDir + ')' }).join('\n')
}

/**
 * Render a `latest_of` result (T16).
 *
 * G9 (no silent degradation) drives the shape: every miss names its own cause,
 * because "not found" alone would merge four situations whose correct responses
 * differ — fix the name, mount the lineage service, fix the policy wiring, or
 * accept that the lineage has no rankable member. The receipt also reports the
 * members it could NOT rank and the lineage members absent from the corpus, since
 * both are facts a caller needs to tell "the lineage is a single session" from
 * "I could not compare the members I found".
 *
 * @param result - what `resolveLatestOf` returned.
 * @param requested - the caller's own spelling, echoed back on a miss.
 * @param anchorId - the session the lineage was anchored on, for the receipt.
 */
function renderLatestOf(result: S2sLatestOfResult, requested: string, anchorId: string): string {
  // One formatter for the two facts that are true of both the ok and the
  // not-found shapes — kept as a plain function of the parts rather than of the
  // union, so a miss does not have to fabricate a fake `ok` object to reuse it.
  const extras = function(unrankable: readonly string[] | undefined, notInCorpus: readonly string[] | undefined, complete: boolean): string {
    const out: string[] = []
    if (unrankable !== undefined && unrankable.length > 0) {
      out.push('  unrankable (no usable createdAt, never chosen): ' + unrankable.join(', '))
    }
    if (notInCorpus !== undefined && notInCorpus.length > 0) {
      out.push('  in the lineage trace but absent from the session corpus: ' + notInCorpus.join(', '))
    }
    if (!complete) {
      // T15's `complete: false`: the chain was not followed to its root, so the
      // candidate set may be incomplete. Saying so is the difference between
      // "this is the newest of the family" and "this is the newest I could see".
      out.push('  NOTE: the lineage could NOT be traced to its root, so newer members may exist outside the known chain.')
    }
    return out.join('\n')
  }
  if (result.kind === 'ok') {
    const who = result.title === undefined ? result.sessionId : result.title + ' (' + result.sessionId + ')'
    const lines = [
      'Latest in the lineage of "' + anchorId + '": ' + who,
      '  state=' + result.state + '  createdAt=' + new Date(result.createdAt).toISOString() + '  ws=' + result.workspaceDir,
      '  chosen from ' + result.candidateCount + ' eligible rankable member(s)  |  lineage complete=' + result.lineageComplete,
    ]
    const more = extras(result.unrankable, result.notInCorpus, result.lineageComplete)
    if (more.length > 0) lines.push(more)
    return lines.join('\n')
  }
  if (result.kind === 'policy-unavailable') {
    return 'Cannot resolve latest_of: the target policy is UNAVAILABLE (' + result.reason + '). This is NOT "no archived sessions" — the archived-session filter could not be read, so eligibility cannot be judged. Failing closed.'
  }
  if (result.kind === 'lineage-unavailable') {
    return 'Cannot resolve latest_of: the lineage service is unavailable (' + result.reason + '). This is NOT "this session has no lineage" — the lineage question could not be answered in this process.'
  }
  // not-found: every branch names its reason.
  //
  // ★ Reachability note (measured on the real host, 2026-11-08): the
  // `anchor-not-found` entry below is **service-layer only** — it never renders
  // through `s2s_latest`. The tool resolves the anchor with `resolve()` FIRST and
  // returns `displayResolve()` on a miss, so a missing anchor never reaches this
  // function. The entry is kept because `resolveLatestOf()` is a public service
  // method with its own tests, and because dropping it would make a service-level
  // miss fall through to the generic sentence and lose the reason. If you ever
  // change the tool to resolve the anchor itself, this becomes live again.
  const byReason: Record<string, string> = {
    'empty-name': 'No anchor given: supply a name or session_id. The lineage search needs a member to anchor on.',
    'anchor-not-found': 'No session titled "' + requested + '" exists, so no lineage could be anchored. Titles must match EXACTLY (this tool does not prefix-match an anchor — an approximation would search the WRONG lineage and report success).',
    'no-ranked-member': 'The lineage was traced, but no eligible member carried a usable createdAt, so nothing could be ranked. Members seen but unrankable are listed below — none of them was chosen.',
  }
  const head = byReason[result.reason] ?? ('latest_of produced no session (' + result.reason + ').')
  const lines = [head]
  if (result.candidates.length > 0) lines.push(describeCandidates([...result.candidates]).join('\n'))
  const more = extras(result.unrankable, result.notInCorpus, result.lineageComplete ?? false)
  if (more.length > 0) lines.push(more)
  return lines.join('\n')
}

function buildThread(broker: S2sBroker, from: string, to: string): S2sThreadEntry[] {
  const records = [
    ...broker.history(to).filter((r) => r.from === from),
    ...broker.history(from).filter((r) => r.from === to),
  ]
  return records.sort((a, b) => a.createdAt - b.createdAt).map((r) => ({ from: r.from, text: r.text, at: r.createdAt }))
}

function modelOf(exec: unknown): { provider?: string; model?: string; reasoningEffort?: string } | undefined {
  const agent = (exec as { agent?: { session?: { requestHeader?: () => { config?: { provider?: string; model?: string; reasoningEffort?: string } } } } } | undefined)?.agent
  const cfg = agent?.session?.requestHeader?.()?.config
  if (cfg === undefined) return undefined
  return {
    ...(cfg.provider === undefined ? {} : { provider: cfg.provider }),
    ...(cfg.model === undefined ? {} : { model: cfg.model }),
    ...(cfg.reasoningEffort === undefined ? {} : { reasoningEffort: cfg.reasoningEffort }),
  }
}

/**
 * Resolve the caller's project scope, AND the label a reader needs to judge it.
 *
 * The label is not decoration. `sameProjectAsCaller` used to return a bare list,
 * so an empty result printed `No sessions found.` with nothing saying it had
 * searched **one** workspace. Measured consequence: an agent looking for a
 * session in another project got that answer, retried the identical query once,
 * then had to blind-guess `all:true` — four round trips for one lookup, and the
 * duplicate call was the tell. A scope that is not stated is a scope the reader
 * has to discover by trial.
 */
function resolveScope(
  infos: readonly S2sSessionInfo[],
  all: boolean | undefined,
  exec: unknown,
): { rows: readonly S2sSessionInfo[]; label: string; narrowed: boolean } {
  if (all === true) return { rows: infos, label: 'all projects', narrowed: false }
  const callerId = (exec as { agent?: { id?: string } } | undefined)?.agent?.id
  if (callerId === undefined) return { rows: infos, label: 'all projects (caller identity unavailable)', narrowed: false }
  const caller = infos.find((info) => info.sessionId === callerId)
  if (caller === undefined) return { rows: infos, label: 'all projects (caller not in the session index)', narrowed: false }
  return {
    rows: infos.filter((info) => info.workspaceDir === caller.workspaceDir),
    label: 'the current project (' + caller.workspaceDir + ')',
    narrowed: true,
  }
}

/**
 * Normalized session id for self-target comparison (T29).
 *
 * The canonical id is `session-<uuid>`; callers may pass the bare uuid or the
 * short form shown by listings. Self-ness must be judged on the normalized
 * pair so none of those spellings sneaks past the guard.
 */
function normalizedSessionId(value: string): string {
  return value.trim().toLowerCase().replace(/^session-/, '')
}

/**
 * The caller id the self-target check must judge on, or `undefined` when the
 * host provided none. `undefined`, empty and whitespace-only are all "identity
 * unavailable" — a blank string is not an identity (T29 review).
 */
function realCallerId(exec: unknown): string | undefined {
  const raw = (exec as { agent?: { id?: string } } | undefined)?.agent?.id
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/**
 * Is the resolved target the calling session itself? (T29)
 *
 * Judged against the **real** caller id from the execution context — never the
 * model-writable `args.from`. The comparison is exact on normalized ids, which
 * covers canonical, bare-uuid and case variants; a *unique* short-prefix self
 * reference is covered too, because by then `resolve()` has already expanded the
 * prefix to the one full id it can only be.
 *
 * @returns true when the target is provably the caller's own session.
 */
function isSelfTarget(exec: unknown, resolvedSessionId: string): boolean {
  const callerId = realCallerId(exec)
  if (callerId === undefined) return false
  return normalizedSessionId(callerId) === normalizedSessionId(resolvedSessionId)
}

/**
 * Whether the self-target check actually ran (T29).
 *
 * The ruling forbids two silent failure modes when the host gives no caller id:
 * reading `args.from` as "not self" (it is model-writable), and claiming
 * protection that never executed. The chosen fail-open is therefore explicit:
 * the send proceeds — it cannot be PROVEN to be self — and the receipt carries a
 * fixed marker so the skipped check is greppable in every transcript.
 */
function selfCheckNote(exec: unknown): string {
  return realCallerId(exec) === undefined
    ? ' [s2s] caller identity unavailable — self-target check skipped (args.from is not trusted as identity).'
    : ''
}

/**
 * The T30 target-policy gate (ruling 2026-10-17 §3).
 *
 * Runs on a resolved `ok` target BEFORE any record/queue/deliver/resume, and —
 * per the ruling — AGAIN after the async budget, immediately before the actual
 * handover, to narrow the archive-state race. The class is RECOMPUTED on every
 * invocation from the fresh registry reading (`resolved.targetClass` is only a
 * snapshot taken at resolve time).
 *
 * Fail-closed on an unavailable policy: unlike the T29 caller-identity
 * fail-open (explicitly approved for that single case), the ruling does NOT
 * extend compatibility to archive policy — when the registry cannot answer,
 * the delivery is refused with `S2S_TARGET_POLICY_UNAVAILABLE` and the precise
 * reason, because refusing is the only state that cannot be a silent
 * mis-delivery to an archived session.
 *
 * @returns `undefined` when the target is eligible; otherwise the refusal text
 *   prefixed with the stable code.
 */
/**
 * Read the filter state defensively: a discovery without the T30 methods (test
 * stubs, older builds) reports unavailable — the fail-closed answer — rather
 * than throwing. Real services always carry the methods (class members).
 */
function safeFilterState(discovery: S2sDiscoveryService): S2sArchiveFilterState {
  try {
    if (typeof discovery.archivedFilterState !== 'function') return { state: 'unavailable', reason: 'registry-absent' }
    return discovery.archivedFilterState()
  } catch {
    return { state: 'unavailable', reason: 'registry-read-failed' }
  }
}

/**
 * Classify defensively: a discovery without the T30 method (test stubs, older
 * builds) yields `unknown` — the fail-closed answer — rather than throwing.
 * Real services always carry the method (a class member).
 */
function safeClassify(discovery: S2sDiscoveryService, filter: S2sArchiveFilterState): (info: { sessionId: string; origin?: string }) => S2sTargetClass {
  return (info) => {
    try {
      if (typeof discovery.classifyTarget !== 'function') return 'unknown'
      return discovery.classifyTarget(info.sessionId, info.origin, filter.state === 'available' ? filter.ids : undefined)
    } catch {
      return 'unknown'
    }
  }
}

/**
 * The T30 target-policy verdict (ruling 2026-10-17 §3), returned STRUCTURED.
 *
 * The refusal is `{code, message}` — the caller throws the `S2sError` itself.
 * Deriving the code from `message.startsWith` is forbidden by `error.ts`
 * ("route on code, never parsing message") and produced a second copy of every
 * code at the throw sites in the first version; that is exactly the defect this
 * shape removes.
 *
 * `recorded` distinguishes the two gate positions. It must be the REAL
 * `noteLedger` return — "the call did not throw" is not evidence a row exists.
 * The verdict text NEVER claims the cancellation already succeeded: whether the
 * row was actually cancelled is proven separately by the caller, from the
 * structured `ledger.cancel` result, and rendered as an explicit
 * `[cancel outcome: …]` suffix.
 */
/**
 * T30: render a refused delivery HONESTLY, item by item (review: "至少列出每种
 * 结果与数量/目标 msgId，不把所有项写成已取消").
 *
 * The lifecycle returns every refused msgId with its structured cancel outcome;
 * this groups them by outcome so a mixed batch (one cancelled, one failed)
 * cannot read as uniformly cancelled — which is exactly what the fixed-text
 * version did.
 *
 * @param resolved - the resolved target (for the label).
 * @param outcome - the lifecycle's structured refusal.
 */
export function renderRefusedOutcome(resolved: Extract<S2sResolveResult, { kind: 'ok' }>, outcome: S2sRefusedOutcome): string {
  const byOutcome = new Map<string, string[]>()
  for (const item of outcome.items) {
    const list = byOutcome.get(item.cancelOutcome) ?? []
    list.push(item.msgId)
    byOutcome.set(item.cancelOutcome, list)
  }
  const parts: string[] = []
  for (const [outcomeText, ids] of byOutcome) {
    parts.push(ids.length + ' message(s) ' + outcomeText + ' [' + ids.join(', ') + ']')
  }
  return 'Refused: "' + labelOf(resolved) + '" — the target policy refused this delivery at the handover point ('
    + outcome.code + '). Per-message cancel outcomes: ' + parts.join('; ')
    + '. The message(s) stay in the target\'s mailbox (never dropped).'
}

export function buildTools(deps: { ctx: Context; broker: S2sBroker; discovery: S2sDiscoveryService; lifecycle?: S2sLifecycleService; budget?: S2sBudget; schedule?: S2sScheduleService; ledger?: S2sLedger; scheduleConfigured?: boolean; lifecycleConfigured?: boolean }): ToolDefinition[] {
  const ctx = deps.ctx
  const broker = deps.broker, discovery = deps.discovery, lifecycle = deps.lifecycle, budget = deps.budget, schedule = deps.schedule, ledger = deps.ledger
  // ★ Whether the operator CONFIGURED a schedule block — passed down from the
  // parent plugin, which is the only place `config.schedule` is visible.
  // Without it the status report could not tell "no block configured" (benign)
  // from "a block IS configured but the service never mounted" (a fault), and
  // had to print a line admitting it could not distinguish them. This closes
  // that: the two states are now separable at the source, not guessed at the
  // reporting site.
  const scheduleConfigured = deps.scheduleConfigured === true
  const wakeUnavailable = deps.lifecycleConfigured ? 'lifecycle not bound at tool registration' : 'lifecycle not configured'
  const resolve = async function(name: string | undefined, sessionId: string | undefined): Promise<S2sResolveResult | { kind: 'err'; reason: string }> {
    if ((name === undefined || name.length === 0) && (sessionId === undefined || sessionId.length === 0)) {
      return { kind: 'err', reason: 'Provide a name (the session title) or a session_id.' }
    }
    return discovery.resolve(name, sessionId)
  }
  /**
   * T30 discovery filtering (shared by s2s_peers / s2s_sessions / s2s_digest).
   *
   * Default: excluded targets are dropped. With `include_*` the excluded rows
   * stay but are explicitly tagged, so a look-back can never read as a list of
   * ordinary peers. The filter capability state is always rendered when it is
   * not `available` — the ruling forbids packaging an unfiltered list as a
   * legal delivery roster.
   */
  const applyTargetPolicyToList = function(infos: readonly S2sSessionInfo[], args: { include_archived?: boolean; include_subagents?: boolean }): { rows: Array<{ line: string; info: S2sSessionInfo }>; note: string } {
    const filter = safeFilterState(discovery)
    const note = filter.state === 'unavailable'
      ? ' [archiveFilter: unavailable (' + filter.reason + ') — archived status unknown; this list is NOT a legal delivery roster]'
      : ''
    const eligible: Array<{ line: string; info: S2sSessionInfo }> = []
    const tagged: Array<{ line: string; info: S2sSessionInfo }> = []
    // ★ Count what the policy removes, per class. Dropping rows silently made
    // an incomplete list read as a complete one: measured, `all:true` alone
    // returned 99 rows while 177 archived/subagent rows existed unseen. A
    // reader who cannot see the subtraction cannot tell a short list from a
    // filtered one, so the count is part of the answer.
    let hiddenArchived = 0
    let hiddenSubagent = 0
    for (const s of infos) {
      const cls = discovery.classifyTarget(s.sessionId, s.origin, filter.state === 'available' ? filter.ids : undefined)
      const line = (s.title ?? '(untitled)') + '  [' + shortId(s.sessionId) + ']  ' + s.state + (cls === 'archived' ? '  [archived]' : cls === 'subagent' ? '  [subagent]' : cls === 'unknown' ? '  [origin-unknown]' : '')
      const row = { line, info: s }
      if (cls === 'eligible') eligible.push(row)
      else if (cls === 'archived') {
        if (args.include_archived === true) tagged.push(row)
        else hiddenArchived += 1
      } else if (cls === 'subagent') {
        if (args.include_subagents === true) tagged.push(row)
        else hiddenSubagent += 1
      } else if (cls === 'unknown') tagged.push(row)
    }
    const hidden: string[] = []
    if (hiddenArchived > 0) hidden.push(String(hiddenArchived) + ' archived')
    if (hiddenSubagent > 0) hidden.push(String(hiddenSubagent) + ' subagent')
    const hiddenNote = hidden.length === 0
      ? ''
      : ' [' + hidden.join(' + ') + ' session(s) hidden by policy — pass include_archived / include_subagents to show them]'
    return { rows: [...eligible, ...tagged], note: note + hiddenNote }
  }
  return [
    defineTool({
      name: 's2s_peers',
      description: 'List live sessions in the current project (all=true lists every project) with title (name) and state. Use the title in s2s_message / s2s_resume.',
      parameters: {
        all: { type: 'boolean', description: 'List sessions across all projects (default: current project only).' },
        include_archived: { type: 'boolean', description: 'Also list archived sessions, explicitly tagged [archived]. Audit only — not delivery permission.' },
        include_subagents: { type: 'boolean', description: 'Also list subagent sessions, explicitly tagged [subagent]. Audit only — not delivery permission.' },
      },
      output: OUTPUT,
      execute: async function(args, exec) {
        const infos = await discovery.list()
        const scope = resolveScope(infos, args.all, exec)
        const live = scope.rows.filter(function(s) { return s.state !== 'dormant' })
        const { rows, note } = applyTargetPolicyToList(live, args)
        // The scope is always named, so an empty answer cannot be mistaken for
        // "there are none anywhere". `s2s_sessions` lists dormant rows too, and
        // is the tool to reach for when this returns nothing.
        const scopeNote = ' [searched: ' + scope.label + (scope.narrowed ? '; pass all:true to search every project' : '') + ']'
        if (rows.length === 0) return { text: 'No live sessions in ' + scope.label + '.' + scopeNote + note }
        return { text: rows.map(function(r) { return r.line }).join('\n') + note + scopeNote }
      },
    }),
    defineTool({
      name: 's2s_sessions',
      description: 'List known sessions in the current project (all=true lists every project) with lifecycle state (live-idle/live-busy/dormant). Show title, short id, state. Use the title as the addr in s2s_message / s2s_resume.',
      parameters: {
        all: { type: 'boolean', description: 'List sessions across all projects (default: current project only).' },
        query: { type: 'string', description: 'Optional substring filter over session title, session id, or workspace directory name.' },
        include_archived: { type: 'boolean', description: 'Also list archived sessions, explicitly tagged [archived]. Audit only — not delivery permission.' },
        include_subagents: { type: 'boolean', description: 'Also list subagent sessions, explicitly tagged [subagent]. Audit only — not delivery permission.' },
      },
      output: OUTPUT,
      execute: async function(args, exec) {
        const allInfos = await discovery.list()
        const scope = resolveScope(allInfos, args.all, exec)
        const query = args.query === undefined || args.query.length === 0 ? undefined : (args.query as string)
        const sessions = query === undefined
          ? scope.rows
          : scope.rows.filter(function(s) { const needle = query.toLowerCase(); return (s.title ?? '').toLowerCase().includes(needle) || s.sessionId.toLowerCase().includes(needle) || s.workspaceDir.toLowerCase().includes(needle) })
        const { rows, note } = applyTargetPolicyToList(sessions, args)
        // ★ An empty result must say WHERE it looked. `No sessions found.` used
        // to be indistinguishable from "none exist anywhere", so a cross-project
        // lookup returned it, the caller retried the same call, then guessed
        // `all:true` — three wasted round trips that all looked like progress.
        const what = query === undefined ? 'sessions' : 'sessions matching "' + query + '"'
        const scopeNote = ' [searched: ' + scope.label + (scope.narrowed ? '; pass all:true to search every project' : '') + ']'
        if (rows.length === 0) return { text: 'No ' + what + ' in ' + scope.label + '.' + scopeNote + note }
        return { text: rows.map(function(r) { const s = r.info; return r.line + '  ws=' + s.workspaceDir + (s.lastActivity === undefined ? '' : '  last=' + new Date(s.lastActivity).toISOString()) }).join('\n') + note + scopeNote }
      },
    }),
    // T16 reachability: `latest_of` needs a TOOL, not just a service method.
    //
    // The measured defect this fixes: `resolveLatestOf()` shipped with 13 green
    // cases, was present in `lib/index.js`, and had **zero call sites** — every
    // one of those 13 tests called `discovery.resolveLatestOf()` directly. So the
    // tests proved the method was correct while the product path from the model
    // to that method did not exist at all. "In the bundle" and "reachable" are
    // two different facts; only this tool makes the second one true.
    //
    // A SEPARATE tool rather than an option on `resolve()`/`s2s_message` on
    // purpose: `resolve()` answers "which session does this NAME mean", while
    // `latest_of` answers "which member of this LINEAGE is newest". Their inputs
    // differ (a name vs a lineage plus an exclusion), and folding the second into
    // the first would change the default semantics that 552 existing cases pin.
    defineTool({
      name: 's2s_latest',
      description: 'Resolve the NEWEST session in a lineage. Anchor on any member by NAME (exact title) or session_id; the server traces that session\'s lineage through the host and returns the most recently created eligible member. Use this after a handover so a message goes to the successor, not the session that was replaced. Ranked by the session header\'s createdAt; members with no usable createdAt are reported as unrankable and never chosen. Read-only: it addresses, it does not send.',
      parameters: {
        name: { type: 'string', description: 'Anchor session title (exact, from s2s_sessions). The lineage is the search space.' },
        session_id: { type: 'string', description: 'Fallback anchor: exact session id, when the title is ambiguous or unknown.' },
        current: { type: 'string', description: 'Optional session id to EXCLUDE from the result — the "give me some OTHER member" case (e.g. the caller\'s own id).' },
      },
      output: OUTPUT,
      execute: async function(args) {
        // Resolve the anchor through the SAME path every other tool uses, so the
        // T30 target policy applies identically. An anchor that is archived or a
        // subagent is refused here rather than silently yielding a lineage.
        const anchor = await resolve(args.name, args.session_id)
        if (anchor.kind === 'err') return { text: anchor.reason }
        if (anchor.kind !== 'ok') return { text: displayResolve(anchor) }
        const current = args.current
        // ★ Pass the anchor's ID, not just its title (2026-11-30). `resolve()`
        // above already produced an id; re-anchoring by title threw that away and
        // made the anchor the only mutable input in the path — a session renamed
        // after the caller read `s2s_sessions` no longer matches its old title,
        // and two sessions sharing a title resolve to whichever one the corpus
        // happens to order first. The id cannot move.
        const result = await discovery.resolveLatestOf(labelOf(anchor), {
          ...(current === undefined ? {} : { current: current }),
          anchorSessionId: anchor.sessionId,
        })
        return { text: renderLatestOf(result, args.name ?? args.session_id ?? '', anchor.sessionId) }
      },
    }),
    defineTool({
      name: 's2s_message',
      description: 'Send a message to a session by its NAME (title, refreshed live) or session_id. Delivers immediately to a live session; to a dormant one it queues and, when lifecycle autoResume=allow, also resumes.',
      parameters: {
        name: { type: 'string', description: 'Target session title (from s2s_sessions). Primary addressing.' },
        session_id: { type: 'string', description: 'Fallback exact session id (when a name is ambiguous).' },
        text: { type: 'string', required: true, description: 'Message text.' },
        reply_to: { type: 'string', description: 'Optional context label for the receiver.' },
        expect_reply: { type: 'boolean', description: 'Open a request/reply expectation for this message. The receipt returns a requestId; nothing is ever reported as "replied" until a linked reply is confirmed landed in your own log. Check s2s_expectations.' },
        reply_to_request_id: { type: 'string', description: 'Explicitly attach this message as the REPLY to that request id (from the requester receipt or s2s_expectations). An unknown id, or one belonging to a different session pair, is refused — it never degrades into an inferred link.' },
        from: { type: 'string', description: 'Optional sender label (defaults to your agent id).' },
        mode: {
          type: 'string',
          enum: ['queue', 'steer'],
          description: 'How to hand the message to a session that is MID-TURN. "queue" (default) gives it an ordinary follow-up turn that runs after the current turn ends - the driver is woken, so it cannot be lost. "steer" injects into the running turn at its next step boundary: faster, but it carries NO delivery guarantee (a cancelled turn can discard it) and the target sees it as a remark inside its current task, not as a new task. An idle target always gets a follow-up turn either way.',
        },
        priority: {
          type: 'string',
          enum: ['high', 'normal', 'low'],
          description: 'Queue priority for a target that is NOT live yet (dormant / mailbox). At drain time the mailbox hands over high first, then normal, then low, keeping arrival order inside one priority. It does not reorder work already inside a live target\'s inbox - that queue belongs to the host, and nothing here writes into it.',
        },
      },
      output: OUTPUT,
      // T29 (review must-fix 2): the self refusal is a real `S2sError` thrown by
      // the body; this wrapper renders domain errors into the receipt so the
      // machine-routable `code` exists on the thrown object AND the caller sees a
      // stable text form. Route on `code`, never on the message.
      execute: async function(args, exec) {
        try {
          return await (async function(): Promise<{ text: string }> {
            let resolved = await resolve(args.name, args.session_id)
            if (resolved.kind === 'err') return { text: resolved.reason }
            if (resolved.kind !== 'ok') return { text: displayResolve(resolved) }
            // ★ Follow a continuation before anything is judged against the target
            //
            // A dormant session may have been CONTINUED into a new one. That fact
            // lives only in the memory plugin's state directory — measured: the
            // successor carries no `parentSession` (so `traceSession()` and
            // `s2s_latest` answer with the SOURCE itself), and it is usually
            // untitled or renamed (so title addressing misses it too). Without
            // this walk, a message to "B" resolves, queues, and reports success
            // while B1 — the session that actually runs — never hears it: the
            // failure is silent, which is the worst shape it could take.
            //
            // Placed immediately after resolution on purpose: the self-target
            // guard, the T30 policy verdict and the anti-loop budget below must
            // all judge the session the message is ACTUALLY going to, not the one
            // the caller happened to name.
            const followed = await followContinuation(resolved, resolve, 'addressed that instead')
            resolved = followed.target
            const followNote = followed.note
            // T29: a session must not message itself. Judged against the REAL caller
            // id (`exec.agent.id`), never `args.from`, which the model can fill with
            // anything. This runs after resolution but BEFORE any record, budget
            // count, queue entry, delivery or wake — a refused self-send must leave
            // no trace at all. The receipt suggests `s2s_schedule`, the supported way
            // to give one's own session a later step.
            if (isSelfTarget(exec, resolved.sessionId)) {
              throw new S2sError(
                'Refused: "' + labelOf(resolved) + '" is the calling session itself (caller id ' + String(exec.agent?.id) + '). A session cannot send an s2s message to itself. To schedule a later step for your own session, use s2s_schedule.',
                'S2S_SELF_TARGET',
              )
            }
            // T30 pre-check: ONE shared verdict — the identity comes from the
            // resolved record (origin + provenance) and the registry snapshot is
            // taken once inside it. `recorded=false`: nothing is on the ledger.
            const verdict = discovery.targetPolicyVerdict(resolved)
            if (verdict !== undefined) throw new S2sError(verdict.message, verdict.code)
            const from = args.from ?? String(exec.agent?.id ?? 'unknown')
            // Validated once, here, so BOTH delivery paths receive the same value
            // and a typo cannot silently fall back to the default.
      const mode = normalizeDeliveryMode(args.mode)
      // Validated by the schema enum, but narrowed here as well: a value the
      // schema and this line disagree on must fall back to the default rather
      // than reach the mailbox as an unknown rank.
      const priority: 'high' | 'normal' | 'low' | undefined =
        args.priority === 'high' || args.priority === 'low' || args.priority === 'normal' ? args.priority : undefined
            if (mode === undefined) {
              throw new S2sError('Refused: mode must be one of ' + S2S_DELIVERY_MODES.join(' / ') + ' (got ' + JSON.stringify(args.mode) + ').', 'S2S_INVALID_MESSAGE')
            }
            const msgId = 'm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
            // C2: the caller's REAL session identity, never `args.from` (a free-text
            // label the model can fill with anything). Every expectation and every
            // link below is anchored to this id.
            const callerId = exec.agent?.id === undefined ? undefined : String(exec.agent.id)
            // Reply linking is decided BEFORE the row is recorded, so an invalid
            // explicit id is refused without leaving a recorded message behind.
            let replyLink: { requestId: string; source: 'explicit' | 'inferred' } | undefined
            // A ledger double, or an older build, may not carry the expectation
            // methods. That is "this host cannot answer", not a delivery failure:
            // the send must still go out, and the receipt must say the feature is
            // unsupported rather than invent an expectation.
            const canReadExpectations = ledger !== undefined && ledger.isOpen
              && typeof (ledger as { queryExpectations?: unknown }).queryExpectations === 'function'
            if (args.reply_to_request_id !== undefined || callerId !== undefined) {
              if (!canReadExpectations) {
                if (args.reply_to_request_id !== undefined) {
                  throw new S2sError('[S2S_EXPECTATION_UNVERIFIABLE] cannot verify reply_to_request_id: the ledger is not open on this host, so no expectation can be read.', 'S2S_INVALID_MESSAGE')
                }
              } else if (callerId !== undefined) {
                // Direction: the expectation is [peer → me]; my reply travels [me → peer].
                const open = await ledger.queryExpectations({ fromSessionId: resolved.sessionId, toSessionId: callerId })
                if (args.reply_to_request_id !== undefined || open.length > 0) {
                  // An explicit id must be judged even when it points the WRONG way,
                  // otherwise a direction failure reads as "no such request" — a
                  // true statement about this pair and a false one about the id.
                  let candidates = open
                  if (args.reply_to_request_id !== undefined && !open.some(function(r) { return r.requestId === args.reply_to_request_id })) {
                    const named = await ledger.getExpectation(args.reply_to_request_id)
                    if (named !== undefined) candidates = [...open, named]
                  }
                  const decision = linkDecision({
                    ...(args.reply_to_request_id === undefined ? {} : { explicitRequestId: args.reply_to_request_id }),
                    expectations: candidates,
                    replyFromSessionId: callerId,
                    replyToSessionId: resolved.sessionId,
                    now: Date.now(),
                  })
                  if (decision.kind === 'invalid-explicit') {
                    throw new S2sError('[S2S_EXPECTATION_INVALID] ' + decision.reason + ' (requestId=' + decision.requestId + '). Refused rather than guessed: an explicit id is never downgraded to an inferred link.', 'S2S_INVALID_MESSAGE')
                  }
                  if (decision.kind === 'explicit' || decision.kind === 'inferred') {
                    replyLink = { requestId: decision.requestId, source: decision.kind }
                  }
                }
              }
            }
            // C2: when a reply is expected, the REQUEST ID must travel with the
            // message. The recipient already receives the sender's session id (the
            // header's `from` defaults to `exec.agent.id`, so it can address the
            // reply), but it cannot open an EXPLICIT link without the request id —
            // and an inferred link never closes the wait, so without this the
            // expectation could never reach `replied`.
            //
            // It goes in the BODY, not the header: history.ts:214 and
            // client/index.js:646 parse the header, and widening that format would
            // touch both parsers for a field only this feature needs. Only
            // `expect_reply: true` messages carry it, so the default path is
            // byte-identical to before.
            const expectRequestId = args.expect_reply === true
              ? 'req-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
              : undefined
            const outgoingText = expectRequestId === undefined || callerId === undefined
              ? args.text
              : args.text + '\n\n[s2s-request] requestId=' + expectRequestId + ' from-session=' + callerId
                + ' — to answer, call s2s_message with reply_to_request_id=' + expectRequestId + ' and session_id=' + callerId + '.'
            // Item ①/④: a fallback match must be visible on the receipt, and this is
            // the receipt where it matters most — delivering to a session chosen by
            // prefix is exactly where an unstated approximation would be harmful.
            const matchNote = matchNoteOf(resolved)
            // T29 observability: if the host gave no caller id, the self check could
            // not run — say so on the receipt AND in the bounded process-level
            // diagnostics, so a budget/queue/delivery throw cannot erase the fact
            // that an unchecked send proceeded (review: the error path must keep
            // the skipped evidence; the exception itself is re-thrown unchanged).
            let callerNote = selfCheckNote(exec) + followNote
            if (callerNote.length > 0) recordSelfCheckSkipped('s2s_message', resolved.sessionId)
            // Record before delivering: the row must exist for the delivery to
            // advance it, and a message that is lost mid-flight is exactly the one a
            // status query later needs to find. The return is the REAL recorded
            // flag for the post-budget refusal (T30: "a row exists" must be proven).
            const recorded = await noteLedger(ledger, 'record', function() {
              return ledger!.record({ msgId: msgId, from: from, to: args.name ?? args.session_id ?? resolved.sessionId, text: outgoingText, ...(args.reply_to === undefined ? {} : { replyTo: args.reply_to }) })
            })
            // C2: a request opens an expectation once its row exists; a reply attaches
            // to the peer's open expectation. Bookkeeping never outranks delivery — a
            // persistence failure is reported on the receipt, not thrown — but it must
            // be visible, so the receipt says exactly which state was reached.
            let expectationNote = ''
            if (recorded && ledger !== undefined && ledger.isOpen && callerId !== undefined) {
              if (args.expect_reply === true) {
                if (typeof (ledger as { recordExpectation?: unknown }).recordExpectation !== 'function') {
                  expectationNote = '\n[s2s-expect] NOT opened: this ledger does not support expectations (no recordExpectation). The message still went out.'
                } else {
                  const requestId = expectRequestId ?? 'req-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
                  try {
                    await ledger.recordExpectation({ requestId: requestId, msgId: msgId, fromSessionId: callerId, toSessionId: resolved.sessionId, createdAt: Date.now() })
                    expectationNote = '\n[s2s-expect] requestId=' + requestId + ' — a reply is AWAITED. Nothing reads as "replied" until a reply is linked AND confirmed landed in your own log; check s2s_expectations.'
                  } catch (error) {
                    expectationNote = '\n[s2s-expect] FAILED to open the expectation (' + String(error instanceof Error ? error.message : error) + ') — this message still went out, but no reply is awaited for it.'
                  }
                }
              }
              if (replyLink !== undefined) {
                if (typeof (ledger as { linkExpectation?: unknown }).linkExpectation !== 'function') {
                  expectationNote += '\n[s2s-expect] NOT linked: this ledger does not support expectations (no linkExpectation).'
                } else {
                  try {
                    const linked = await ledger.linkExpectation(replyLink.requestId, { replyMsgId: msgId, source: replyLink.source, at: Date.now() })
                    expectationNote += '\n[s2s-expect] linked to ' + replyLink.requestId + ' (' + replyLink.source + (linked.outcome === 'already-linked' ? ', already linked' : '') + '). '
                      + (replyLink.source === 'inferred'
                        ? 'This is a CANDIDATE link: it does not close the wait and does not stop the timeout.'
                        : 'The request closes only once this reply is confirmed landed.')
                  } catch (error) {
                    expectationNote += '\n[s2s-expect] FAILED to link this message to ' + replyLink.requestId + ' (' + String(error instanceof Error ? error.message : error) + ').'
                  }
                }
              }
            }
            callerNote += expectationNote
            let warn: string | undefined
            if (budget !== undefined) {
              // hop is 0 by design here: `maxHops` currently bounds only *forwarded*
              // chains (messages carrying a hop count), not direct sends — the
              // judgment is `hop >= maxHops`, so a direct send at hop 0 never trips
              // it. For direct sends the active budget protections are the per-pair
              // rate limit and (when configured) the semantic judge. Do not change
              // this to hop=1 without a separate ruling: it would alter budget
              // behavior, not just docs (T29 scope).
              const result = await budget.check(from, resolved.sessionId, 0, buildThread(broker, from, resolved.sessionId), modelOf(exec))
              if (result?.verdict === 'warn') warn = result.reason
            }
            // T30 post-budget re-check: the archive state may have flipped while
            // the budget ran. The shared verdict re-reads the registry ONCE
            // inside itself, and the resolved record carries the identity
            // (origin + provenance) — so this classifies exactly as the
            // pre-check did. `recorded` is the real noteLedger return.
            const rerefusal = discovery.targetPolicyVerdict(resolved)
            if (rerefusal !== undefined) {
              // The cancel result is OBSERVABLE either way (ruling: cancel 失败
              // 不得被吞). `ledger.cancel` returns a STRUCTURED outcome — "did
              // not throw" proves nothing (the row may be missing, handed off,
              // terminal, or the CAS may have lost). Only `cancelled` counts as
              // a cancellation; everything else is reported as not-cancelled,
              // and the message is NEVER handed over regardless.
              let cancelOutcome = 'cancel-unavailable'
              if (ledger !== undefined && ledger.isOpen) {
                try {
                  const result = await ledger.cancel(msgId, rerefusal.message)
                  if (result.outcome === 'cancelled') cancelOutcome = 'cancelled'
                  else cancelOutcome = 'not-cancelled (' + result.outcome + (result.outcome === 'not-cancellable' ? ': ' + result.status : '') + ')'
                } catch (error) {
                  cancelOutcome = 'cancel-failed'
                  recordSelfRefusalCancelFailure({ msgId, at: Date.now(), error: String(error) })
                }
              } else {
                recordSelfRefusalCancelFailure({ msgId, at: Date.now(), error: 'ledger not open — queued row could NOT be cancelled' })
              }
              throw new S2sError(rerefusal.message + ' [cancel outcome: ' + cancelOutcome + ']', rerefusal.code)
            }
            if (resolved.state !== 'dormant') {
              // §12.3 gate: the ledger decides whether this attempt may hand the message over,
// and says WHY. A boolean here was a real defect — "the CAS returned false" was
// read as "carry on and deliver", which would hand over a message the ledger had
// already recorded as `cancelled`. Sending something explicitly cancelled is a
// behavioural error, not a duplicate, so the reason has to be inspectable.
// `undefined` means no ledger mounted (or the check failed): deliver anyway,
// because bookkeeping must never outrank delivery (T6b) — `readLedger` has already
// left the warning trace (G9).
              const claim = await readLedger(ledger, 'claimDelivery', function() { return ledger!.claimDelivery(msgId) })
              if (claim !== undefined && claim.decision === 'refuse') {
                const why = claim.reason === 'terminal'
                  ? 'The ledger had already judged this message (cancelled / dead-lettered), so sending it would carry out a decision that was deliberately not taken.'
                  : claim.reason === 'delivered'
                    ? 'It already reached the target, so sending again would create a second message.'
                    : claim.reason === 'in-flight'
                      ? 'Another attempt is in flight for it; sending would duplicate it.'
                      : 'The claim was lost to a concurrent writer, so this attempt does not own the row.'
                return { text: 'NOT delivered: the ledger refused to hand over "' + labelOf(resolved) + '" (' + claim.reason + '). ' + why + callerNote + (warn === undefined ? '' : '\n[s2s-budget] ' + warn) }
              }
              const delivered = broker.deliver(resolved.sessionId, { from: from, text: outgoingText, msgId: msgId, ...(args.reply_to === undefined ? {} : { replyTo: args.reply_to }), ...(mode === undefined ? {} : { mode: mode }), ...(priority === undefined ? {} : { priority: priority }) })
              const state = delivered.state
              // `absent` means no live agent was there after all — the message was
              // handed to nobody, so the ledger must keep it `queued`. Marking it
              // `inboxed` on `absent` would report an acceptance that never happened,
              // which is exactly the overclaiming invariant I1 forbids.
              if (state !== 'absent') {
                await noteLedger(ledger, 'markInboxed', function() { return ledger!.markInboxed(msgId, resolved.sessionId) })
                // The row is `inboxed` and the target is live: a short-delay
                // reconcile turns "queued" into "landed" within seconds instead
                // of at the top of the hour. See `scheduleRejudge`.
                scheduleRejudge(ledger, resolved.sessionId)
              } else {
                // The attempt has to be undone, not just left unconfirmed: without
                // this the row stays `delivering` until the next process start, so an
                // undeliverable message would be retried only after a restart.
                // `readLedger` rather than `noteLedger` because the rollback reports a
                // boolean (did it apply?) and `noteLedger`'s signature would discard it.
                await readLedger(ledger, 'markAttemptFailed', function() {
                  return ledger!.markAttemptFailed(msgId, 'broker reported absent: the resolved session had no live agent, so the message reached nobody')
                })
              }
              // T9: the wording must not outrun the fact. `broker.deliver` returning
              // a state means the message was handed to the live agent — it is NOT
              // evidence the target's log now contains it, which is the only sense of
              // "delivered" this project accepts (I1). The old line printed an
              // unqualified `Delivered to …` even on the `absent` branch, i.e. for a
              // message that reached nobody. Three outcomes now read differently.
              if (state === 'absent') {
                return { text: 'NOT delivered: "' + labelOf(resolved) + '" resolved but had no live agent (broker state=absent), so the message reached nobody (left queued).' + callerNote + (warn === undefined ? '' : '\n[s2s-budget] ' + warn) }
              }
              // ★ Say what the hand-over MEANS, not just that it happened. The old
              // line said `state=busy` and left the reader to discover, by waiting,
              // whether the message would be seen in a second or in an hour — and
              // whether it could be dropped at all. Those are different promises:
              // a follow-up turn is woken for and cannot be discarded; an injected
              // remark is claimed at the next step boundary and CAN be dropped with
              // a cancelled turn.
              const how = delivered.via === 'inject'
                ? 'by context injection into the running turn (claimed at its next step boundary — NO delivery guarantee: a cancelled turn can discard it)'
                : 'as a follow-up turn (the driver is woken for it; it runs after the current turn ends)'
              // ★ A follow-up turn is drained by whatever turn the host starts
              // next, and one turn does NOT consume one message: measured on
              // gochat `1696f9ef` (2026-11-29) 57 turns consumed 0, 1 or up to 9
              // messages each, and one message queued at 12:22:20Z was still
              // unconsumed 9 min later while a sibling queued a minute earlier
              // had landed. So the receipt must not leave the reader believing
              // "it will run next turn". Absence of the count is reported as
              // "not readable" — never as 0.
              const pending = delivered.pendingInbox === undefined
                ? ' Waiting input in the target inbox: NOT READABLE (this host exposes no inbox, so "it will run next" is unverified).'
                : ' Waiting input in the target inbox now: ' + delivered.pendingInbox.nextTurn + ' queued turn(s) + ' + delivered.pendingInbox.nextStep + ' next-step item(s). A queued turn is consumed by whatever turn the host starts next — that is NOT one message per turn.'
              return { text: 'Handed to "' + labelOf(resolved) + '"' + matchNote + ' ' + how + ' — state=' + state + '.' + pending + ' This means the agent accepted it, NOT that it is in the target\'s log yet; that is what s2s_reconcile (or s2s_history) confirms.' + callerNote + (warn === undefined ? '' : '\n[s2s-budget] ' + warn) }
            }
            if (lifecycle === undefined) return { text: '"' + labelOf(resolved) + '" is dormant; ' + (deps.lifecycleConfigured ? wakeUnavailable : 'no lifecycle is configured') + '. No wake requested.' + callerNote }
              const outcome = await lifecycle.queueForDormant({ sessionId: resolved.sessionId, from: from, text: outgoingText, msgId: msgId, ...(args.reply_to === undefined ? {} : { replyTo: args.reply_to }), ...(mode === undefined ? {} : { mode: mode }), ...(priority === undefined ? {} : { priority: priority }) })
              // A wake hands the whole mailbox over to the agent that just came
              // up, so the same "inboxed until the hourly sweep" lag applies to
              // every row it drained — re-judge them on the same short delay as a
              // live hand-over. Skipped when nothing was handed over (`queued`
              // means the target stayed dormant).
              if (outcome !== 'queued') scheduleRejudge(ledger, resolved.sessionId)
            if (typeof outcome === 'object' && outcome.kind === 'refused') {
              // T30 (review: refusal results must survive the queueForDormant
              // boundary): the lifecycle returns EVERY refused msgId with its
              // structured cancel outcome. The tools consume it verbatim — they
              // never cancel again (a second cancel of an already-cancelled row
              // reported `not-cancelled` and misread a successful refusal). The
              // aggregation names each outcome and its count, so a mixed batch
              // cannot read as "all cancelled".
              throw new S2sError(renderRefusedOutcome(resolved, outcome), outcome.code)
            }
            const queued = await lifecycle.queuedCount(resolved.sessionId)
            // T9: `drain()` hands the queue to the agent, which is the same handover
            // the live path reports — so the same restraint applies. The old wording
            // said a bare "delivered", which a reader takes as "it is in the log".
            //
            // The three outcomes are kept apart because each is a different fact.
            // `'already-live'` is reachable HERE only through a race: `resolved.state`
            // is a snapshot taken before the `record`/`budget.check` awaits, so a
            // target woken in that window reaches `queueForDormant` and comes back
            // without a resume. Wording it "Woke" would claim a wake that did not
            // happen; wording it "Queued … nothing has been delivered yet" would be
            // the opposite lie, since the queue WAS handed over. Both are I1
            // violations, so it gets its own line.
            const head = labelOf(resolved)
            const base = outcome === 'resumed'
              ? 'Woke "' + head + '"' + matchNote + ' and handed the queued message(s) to it (queue now: ' + queued + '). Log presence is confirmed by s2s_reconcile / s2s_history.'
              : outcome === 'already-live'
                ? 'Handed the queued message(s) to "' + head + '"' + matchNote + ', which was ALREADY live by the time the queue reached it (queue now: ' + queued + ')— no resume was performed. The session looked dormant when resolved, so this state changed mid-call. Log presence is confirmed by s2s_reconcile / s2s_history.'
                : 'Queued for "' + head + '" (' + queued + ' total). It is dormant and autoResume is off, so nothing has been delivered yet.'
            return { text: base + callerNote + (warn === undefined ? '' : '\n[s2s-budget] ' + warn) }
          })()
        } catch (error: unknown) {
          // Only the T29 self refusal is rendered. Other S2sError codes keep their existing contract (e.g. the unsafe-id guard in s2s_resume is asserted to REJECT upstream), so this wrapper must not swallow them.
          // T30: the three target-policy codes join the approved render set (the ruling permits exactly these; other S2sError contracts, e.g. the unsafe-id guard, still reject upstream).
          if (error instanceof S2sError && ['S2S_SELF_TARGET', 'S2S_ARCHIVED_TARGET', 'S2S_SUBAGENT_TARGET', 'S2S_TARGET_POLICY_UNAVAILABLE'].includes(error.code)) return { text: '[' + error.code + '] ' + error.message }
          throw error
        }
      },
    }),
    defineTool({
      name: 's2s_resume',
      description: 'Wake a dormant (done) session by NAME (title) or session_id and deliver one message. With autoResume=allow resumes immediately; with deny queues.',
      parameters: {
        name: { type: 'string', description: 'Target session title. Primary addressing.' },
        session_id: { type: 'string', description: 'Fallback exact session id when a name is ambiguous.' },
        text: { type: 'string', required: true, description: 'Message text to deliver after the wake.' },
        from: { type: 'string', description: 'Sender label.' },
      },
      output: OUTPUT,
      // T29 (review must-fix 2): same domain-error wrapper as s2s_message.
      execute: async function(args, exec) {
        try {
          return await (async function(): Promise<{ text: string }> {
            if (lifecycle === undefined) return { text: 's2s ' + (deps.lifecycleConfigured ? wakeUnavailable : 'lifecycle is not configured') + '; check s2s_status.' }
            let resolved = await resolve(args.name, args.session_id)
            if (resolved.kind === 'err') return { text: resolved.reason }
            if (resolved.kind !== 'ok') return { text: displayResolve(resolved) }
            // ★ The same continuation walk as s2s_message (2026-12-05). Resuming a
            // session that was replaced in a continuation would bring the RETIRED
            // one back to life, leaving two live branches on the same work — worse
            // than queueing on it, because the dead branch starts spending tokens.
            const followed = await followContinuation(resolved, resolve, 'that is what this call targets instead')
            resolved = followed.target
            const followNote = followed.note
            // T29, same gate as s2s_message: waking one's own session is a self-send
            // through the mailbox, so it is refused before any record, queue entry or
            // resume — a dormant wake would otherwise fabricate lifecycle activity on
            // the caller itself.
            if (isSelfTarget(exec, resolved.sessionId)) {
              throw new S2sError(
                'Refused: "' + labelOf(resolved) + '" is the calling session itself (caller id ' + String(exec.agent?.id) + '). A session cannot wake itself. To schedule a later step for your own session, use s2s_schedule.',
                'S2S_SELF_TARGET',
              )
            }
            // T30 pre-check, same as s2s_message: ONE shared verdict over the
            // resolved record's authoritative identity.
            const verdict = discovery.targetPolicyVerdict(resolved)
            if (verdict !== undefined) throw new S2sError(verdict.message, verdict.code)
            S2sLifecycleService.assertSafeSessionId(resolved.sessionId)
            const from = args.from ?? String(exec.agent?.id ?? 'unknown')
            // T29: same skipped-check record as s2s_message — a wake that proceeds
            // without identity evidence must be visible even if queue/record throws.
            if (selfCheckNote(exec).length > 0) recordSelfCheckSkipped('s2s_resume', resolved.sessionId)
            const msgId = 'wake-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
            // Record before queueing, exactly as `s2s_message` does. Without this the
            // dormant `drain()` reaches `markInboxed()` with no row to advance: the
            // wake was delivered, the ledger kept nothing, and `s2s_reconcile`
            // reported `examined=0` forever. Measured on the real host — the target's
            // log held `[s2s-lifecycle message] msgId=wake-…` while the ledger had
            // zero rows for it. `markInboxed` must not be the one to create the row:
            // that would fabricate a `record` and hide a missing one.
            const recorded = await noteLedger(ledger, 'record', function() {
              return ledger!.record({ msgId: msgId, from: from, to: args.name ?? args.session_id ?? resolved.sessionId, text: args.text })
            })
            // T30 post-record re-check: refuse with the queued row explicitly
            // cancelled (never retryable ghost work). ONE shared verdict — the
            // registry snapshot and the classification are taken inside it.
            // `recorded` is the REAL noteLedger return — "record did not throw"
            // is not evidence a row exists.
            const rerefusal = discovery.targetPolicyVerdict(resolved)
            if (rerefusal !== undefined) {
              let cancelOutcome = 'cancel-unavailable'
              if (ledger !== undefined && ledger.isOpen) {
                try {
                  const result = await ledger.cancel(msgId, rerefusal.message)
                  if (result.outcome === 'cancelled') cancelOutcome = 'cancelled'
                  else cancelOutcome = 'not-cancelled (' + result.outcome + (result.outcome === 'not-cancellable' ? ': ' + result.status : '') + ')'
                } catch (error) {
                  cancelOutcome = 'cancel-failed'
                  recordSelfRefusalCancelFailure({ msgId, at: Date.now(), error: String(error) })
                }
              } else {
                recordSelfRefusalCancelFailure({ msgId, at: Date.now(), error: 'ledger not open — queued row could NOT be cancelled' })
              }
              throw new S2sError(rerefusal.message + ' [cancel outcome: ' + cancelOutcome + ']', rerefusal.code)
            }
            const outcome = await lifecycle.queueForDormant({ sessionId: resolved.sessionId, from: from, text: args.text, msgId: msgId })
            if (typeof outcome === 'object' && outcome.kind === 'refused') {
              // T30: same consumption rule as s2s_message — the lifecycle's
              // structured items are rendered verbatim, never cancelled again.
              throw new S2sError(renderRefusedOutcome(resolved, outcome), outcome.code)
            }
            const queued = await lifecycle.queuedCount(resolved.sessionId)
            // T9: same restraint as `s2s_message` — a wake hands the queue over, it
            // does not put anything in the target's log on its own.
            //
            // The confirmation pointer is only offered when this process actually
            // recorded the row. An unopened or absent ledger makes `record()` a
            // no-op, and naming `s2s_reconcile` in that state would point the reader
            // at a source that structurally cannot answer — the overclaim I1 forbids,
            // one level removed (the claim is about the evidence, not the delivery).
            // That is why the gate is `noteLedger`'s own return, not `ledger.isOpen`:
            // an open ledger whose write threw is just as untracked.
            const confirm = recorded
              ? ' Log presence is confirmed by s2s_reconcile / s2s_history.'
              : ' This message is NOT tracked in the ledger, so s2s_reconcile cannot see it — read the target\'s own log with s2s_history instead.'
            // I1: the receipt must match which of the two handover paths ran.
            // `queueForDormant` reports `'resumed'` only when `registry.resume`
            // actually ran; a target that was live all along reports
            // `'already-live'`, and that branch must NOT say "resumed" — nothing
            // was woken and no preset was composed (see `presetUnavailableReason`
            // in `s2s_status`). Before this split both paths printed "resumed and
            // the queued message(s) were handed to it", which claimed a wake that
            // never happened for any live target — and `s2s_resume` has no state
            // guard, so that was an ordinary call path, not an edge case.
            const head = 'Session "' + labelOf(resolved) + '"' + matchNoteOf(resolved)
            if (outcome === 'resumed') {
              return { text: head + ' resumed and the queued message(s) were handed to it (queue now: ' + queued + ').' + confirm + selfCheckNote(exec) + followNote }
            }
            if (outcome === 'already-live') {
              return { text: head + ' was already live — NO resume was performed (so no preset was composed); the queued message(s) were handed to the running agent (queue now: ' + queued + ').' + confirm + selfCheckNote(exec) + followNote }
            }
            return { text: head + ' is dormant; queued (' + queued + ' total) — nothing delivered yet.' + selfCheckNote(exec) + followNote }
          })()
        } catch (error: unknown) {
          // Only the T29 self refusal is rendered. Other S2sError codes keep their existing contract (e.g. the unsafe-id guard in s2s_resume is asserted to REJECT upstream), so this wrapper must not swallow them.
          // T30: the three target-policy codes join the approved render set (the ruling permits exactly these; other S2sError contracts, e.g. the unsafe-id guard, still reject upstream).
          if (error instanceof S2sError && ['S2S_SELF_TARGET', 'S2S_ARCHIVED_TARGET', 'S2S_SUBAGENT_TARGET', 'S2S_TARGET_POLICY_UNAVAILABLE'].includes(error.code)) return { text: '[' + error.code + '] ' + error.message }
          throw error
        }
      },
    }),
    defineTool({
      name: 's2s_status',
      description: 'Report what s2s knows about itself: ledger backend and whether it opened, per-session queue depth, the last resume\'s preset outcome, and whether history is durable. Use it to tell a real degradation from a silent one.',
      parameters: {
        session_id: { type: 'string', description: 'Optional: restrict the per-session sections to one session id.' },
      },
      output: OUTPUT,
      execute: async function(args) {
        const lines: string[] = []

        // T26: a status read is a *sample*, and every number below is only true
        // as of the instant it was taken. Live session data drifts, so the
        // reading is worthless for later comparison without its timestamp, and
        // the numbers mean different things depending on which store answered.
        const sampledAt = Date.now()
        const backendOf = ledger === undefined ? 'none (no ledger mounted)' : ledger.isOpen ? String(ledger.backend) : 'none (ledger constructed but not open)'
        lines.push('as of: ' + new Date(sampledAt).toISOString() + ' (t=' + sampledAt + '), backend=' + backendOf
          + ' — these numbers are a point-in-time sample and will drift.')
        lines.push(projectionStatus())

        // Ledger: the single most load-bearing optional dependency. Its absence
        // must be stated as a fact, not left to be inferred from empty results.
        if (ledger === undefined) {
          lines.push('ledger: NOT MOUNTED — nothing is being tracked durably.')
        } else if (!ledger.isOpen) {
          lines.push('ledger: mounted but NOT OPEN — every write degrades to "untracked" (bookkeeping never blocks delivery). '
            + 'Cause: no `storageDomain` service (or its open failed). s2s_status/history have nothing durable to read.')
        } else {
          lines.push('ledger: open (backend=' + String(ledger.backend) + ').')
        }

        // ★ C3 overdue sweep, stated explicitly. From the outside "no notice
        // arrived" and "the sweep never ran" look identical, so the timer reports
        // its own state — and the delivery guarantee is declared here rather than
        // implied (§3.7.1: at-least-once, with a duplicate window).
        if (ledger !== undefined && ledger.isOpen && typeof (ledger as { queryNotifications?: unknown }).queryNotifications === 'function') {
          const tasks = await ledger.queryNotifications()
          const pendingTasks = tasks.filter(function(t) { return t.state === 'pending' }).length
          const deliveredTasks = tasks.length - pendingTasks
          const sweep = deps.ctx.get('s2sExpectations') as {
            status?: () => { timerArmed: boolean; intervalMs: number; ticks: number; lastTickAt?: number; lastResult?: unknown }
          } | undefined
          const self = typeof sweep?.status === 'function' ? sweep.status() : undefined
          lines.push('expectations: ' + deliveredTasks + ' notice(s) delivered, ' + pendingTasks + ' pending; deadline='
            + Math.round(ledger.expectationDeadlineMs / 1000) + 's from landing. Delivery guarantee: at-least-once '
            + '(task written before the send, marked after; a repeat is possible in that window, a silent drop is not).')
          lines.push('  sweep: ' + (self === undefined
            ? 'NOT MOUNTED — deadlines never advance without a status read'
            : self.timerArmed
              ? 'armed every ' + self.intervalMs + 'ms, ticks=' + self.ticks
                + (self.lastTickAt === undefined ? ', NOT RUN YET in this process' : ', last=' + new Date(self.lastTickAt).toISOString() + ' ' + JSON.stringify(self.lastResult ?? {}))
              : 'OFF (timerIntervalMs=0 — driven explicitly, e.g. by tests)'))
        }

        // ★ Untracked deliveries — the read-back for a failure that used to be
        // invisible. `markInboxed()` warns through the plugin logger when its row
        // is missing, and that logger is never persisted, so "the delivery was
        // tracked" and "it silently was not" left identical evidence. Measured on
        // the real host: a dormant wake landed in the target's log while the
        // ledger held zero rows for it. Printed only when non-empty, because a
        // permanent "0" line trains the reader to skip it.
        const untracked = ledgerDiagnostics.untrackedDeliveries ?? []
        if (untracked.length > 0) {
          lines.push('ledger UNTRACKED deliveries: ' + untracked.length + ' delivery(ies) could not be tracked '
            + '(no row to advance at handover — the sending entry never recorded it):')
          for (const u of untracked) {
            lines.push('  ' + u.msgId + ' -> ' + u.resolvedSessionId + '  at=' + new Date(u.at).toISOString())
          }
          lines.push('  These appear in the target\'s session log but are absent from the ledger, so s2s_reconcile cannot see them. Read them with s2s_history.')
        }

        // T29: recent resolutions that proceeded WITHOUT a self-target check
        // (caller id unavailable at the time). Printed only when non-empty, for
        // the same reason as the block above. Wording is deliberately NOT
        // "sent"/"queued": the event is recorded BEFORE the first side effect, so
        // a budget/queue/delivery throw may mean nothing was handed at all. This
        // block is the surviving evidence in exactly that case.
        const skipped = readSelfCheckSkipped()
        if (skipped.length > 0) {
          lines.push('self-target check skipped for ' + skipped.length + ' recent resolved attempt(s)'
            + ' (caller identity unavailable; retained <= 10, process-scoped — not a delivery-success record):')
          for (const s of skipped) {
            lines.push('  ' + s.tool + ' -> ' + s.target + '  at=' + new Date(s.at).toISOString())
          }
        }

        // T30: the lifecycle's own cancel outcomes for refused messages —
        // including the agent/created bypass, where no tool call is involved and
        // a logger line is not a ledger proof. Rendered only when non-empty.
        const outcomes = readDrainRefusalOutcomes()
        if (outcomes.length > 0) {
          lines.push('drain refusals with cancel outcomes (retained <= 20, process-scoped):')
          for (const o of outcomes) {
            lines.push('  ' + o.msgId + ' -> ' + o.sessionId + '  code=' + o.code + '  cancel=' + o.cancelOutcome + '  at=' + new Date(o.at).toISOString())
          }
        }

        // ★ T27 clock-jump guard. Rendered even when the count is 0, unlike the drain
// refusals above. The spec requires an implausible `nextAttemptAt` to be "clamped
// AND logged", and a logger is not a durable artifact on this host — so this line
// is the only place the guard can be confirmed to have run, and the only place a
// later reader can tell "the guard never fired" from "the guard is not in this
// build". An always-present line carries that distinction; a conditional one would
// collapse it into "no line", which means both things at once.
const clamps = readClampedNextAttempts()
if (clamps.length === 0) {
  lines.push('clock-jump guard: no nextAttemptAt clamp applied in this process (the guard is armed; nothing was implausibly far ahead).')
} else {
  lines.push('clock-jump guard: ' + clamps.length + ' nextAttemptAt clamp(s) applied (retained <= 20, process-scoped):')
  for (const c of clamps) {
    lines.push('  ' + c.msgId + '  previous=' + new Date(c.previousAt).toISOString()
      + '  intended=' + new Date(c.intendedAt).toISOString()
      + '  clamped-to=' + new Date(c.clampedTo).toISOString()
      + '  at=' + new Date(c.at).toISOString())
  }
}

        // History durability: T11 gave history a durable read path, so the old
        // flat "process-scoped only" claim is no longer true and must not be
        // printed. What matters now is *which* source can answer.
        const ledgerAnswers = ledger !== undefined && ledger.isOpen
        lines.push('history: ' + (ledgerAnswers
          ? 'durable read path ACTIVE on both sources (ledger + the target\'s session log).'
          : 'the ledger cannot answer (not open), so history falls back to the TARGET\'S SESSION LOG — '
            + 'still durable across restarts, but only for deliveries whose header landed in that log.')
          + ' The in-process buffer is process-scoped and a restart clears it; it is a last resort, not the read path.')

        // Resume reports: the G9 discriminator that used to exist only in the
        // logger. This is the read-back that makes it externally checkable.
        // Diagnostic only: a late service has not received the target-policy hook.
          let visible: string = 'lookup-error'
          try {
            const current = deps.ctx.get('s2sLifecycle')
            // ★ Identity is not the test: cordis returns a proxy, so a bound
            // service compares unequal and used to be reported as `unbound` on a
            // perfectly healthy host (issue #3, reproduced across four restarts).
            // `unknown` is the honest reading when the binding cannot be proven —
            // never `unbound`, which asserts something we did not observe.
            visible = lifecycleBindingVisibility(current, lifecycle)
          } catch { /* distinguish lookup failure from absence */ }
          lines.push(`lifecycle: configured=${deps.lifecycleConfigured ?? 'unknown'} boundAtApply=${lifecycle !== undefined} current=${visible}`)
          // The delivery contract, stated where a version mismatch will be
          // looked for. These members come from dsh-agent-loop's ReactLoopAgent,
          // not from dsh-agent's `Agent` (0.3 declares only `id`) — issue #2.
          if (visible === 'unknown') {
            lines.push('lifecycle-binding: the lookup returned a service that is not provably this instance, so the binding is UNOBSERVABLE. This is not a failure: wakes, drains and delivery all report separately (see `resumes:` below), and `boundAtApply` still records whether apply got an instance.')
          }
          lines.push('agent-contract: delivery needs ' + REQUIRED_AGENT_CAPABILITIES.join(' / ')
            + ' from @deepseek-ai/dsh-agent-loop; a host without them fails with S2S_INCOMPATIBLE_AGENT, not a TypeError.')
        const reports = lifecycle === undefined
          ? []
          : (args.session_id === undefined ? lifecycle.resumeReports_() : [lifecycle.resumeReport(args.session_id)].filter(function(r) { return r !== undefined }))
        if (lifecycle === undefined) {
          lines.push('resumes: ' + wakeUnavailable + ' — dormant wakes are unavailable.')
        } else if (reports.length === 0) {
          lines.push('resumes: none recorded in this process.')
        } else {
          lines.push('resumes: ' + reports.length + ' recorded in this process (newest first):')
          for (const r of reports) {
            const when = new Date(r.at).toISOString()
            const preset = r.preset === undefined
              ? 'preset=NOT APPLIED (' + (r.presetUnavailableReason ?? 'unknown reason') + ')'
              : 'preset=' + (r.preset.substituted ? 'SUBSTITUTED' : 'as-recorded') + ' [' + r.preset.detail + ']'
            lines.push('  ' + r.sessionId + '  at=' + when + '  ' + preset)
          }
        }

        // ★ C1 activity observation (2026-12-14). Only when the caller named a
        // session: this reads that session's log through `sessionQuery.readSession()`
        // (I3 — replay validating, does not activate the session) and answers one
        // question, "did it finish a turn after our latest landed message?".
        //
        // It is NOT a consumption verdict and NOT a reply verdict: a target busy
        // with another task can finish that task after receiving ours without ever
        // processing it (plan §3.2.1). Consumption is therefore printed as
        // `unknown` rather than filled with a plausible-looking value.
        if (args.session_id !== undefined) {
          const sessionQuery = deps.ctx.get('sessionQuery') as SessionQueryLike | undefined
          const activityLines = await describeSessionActivity({
            ledger: deps.ledger,
            query: sessionQuery,
            sessionId: args.session_id,
          })
          for (const line of activityLines) lines.push(line)
        }

        // ★★ RENAMED `queue` → `mailbox` (2026-11-29). The old name read as
        // "messages this session has waiting", but it counts only OUR durable
        // mailbox — the one the dormant path writes and `drain()` empties. Once
        // a live target is handed a message, it leaves that mailbox and sits in
        // the TARGET's own `agent.inbox.nextTurn`, which this line never counted.
        // Measured on gochat: a session with 2 messages genuinely queued in
        // `nextTurn` still printed `queue: … = 0 message(s) waiting`. Two
        // different queues sharing one name is the same "0 means two things"
        // defect this block already guards against — so the name now says which
        // queue it is, and the target-inbox numbers are reported by the delivery
        // receipt (`pendingInbox`) where they are actually observable.
        //
        // ★★ BUT "0" MUST NOT MEAN TWO THINGS (G9, measured on the live host
        // 2026-10-26): `queuedCount(id)` does no existence check, so
        //     mailbox: nonexistent-session-00000000 = 0 message(s) waiting.
        // rendered identically to a real session with an empty queue. "Nothing
        // waiting" and "there is no such session" are the same shape again.
        // When the caller named a session explicitly, resolve it first and say
        // so plainly; `queuedCount` is then only called for a real id.
        if (lifecycle !== undefined) {
          const targets = args.session_id === undefined
            ? [...new Set(reports.map(function(r) { return r.sessionId }))]
            : [args.session_id]
          for (const id of targets) {
            // ★ Read by the spelling the registry actually keys on (2026-12-04).
            //
            // `targets` holds the caller's own input — an 8-hex prefix or a bare
            // uuid. Both reads below hand the id to services that look agents up
            // with `agents.get()`, which is an EXACT match on `session-<uuid>`
            // with no prefix resolution. So `inbox:` answered "no live agent" for
            // a session that was live and writing: same session, two spellings,
            // opposite answers (`1696f9ef-…` → no live agent; `session-1696f9ef-…`
            // → `0 queued + 0 next-step`). A lookup miss is not a fact about the
            // target, so the resolved id — not the caller's shorthand — is what
            // gets read. The line still prints `id`, so the receipt shows what the
            // caller asked about rather than quietly substituting another name.
            let readId = id
            if (args.session_id !== undefined) {
              // `resolve` returns `{ kind: 'err' }` for a bad request and the
              // discovery variants for a real lookup — handle ALL of them, or an
              // unhandled kind would fall through to `queuedCount` and print a
              // fabricated 0 (the very defect this block exists to prevent).
              const resolved = await resolve(undefined, args.session_id)
              if (resolved.kind === 'err') {
                lines.push('mailbox: ' + id + ' = UNKNOWN — ' + resolved.reason
                  + ' This is NOT "0 waiting".')
                continue
              }
              if (resolved.kind === 'not-found') {
                lines.push('mailbox: ' + id + ' = UNKNOWN — searched '
                  + String(resolved.totalCandidates ?? 0) + ' sessions, this id matches none.'
                  + ' This is NOT "0 waiting": a non-existent id has no queue to read.')
                continue
              }
              if (resolved.kind === 'ambiguous') {
                lines.push('mailbox: ' + id + ' = UNKNOWN — this id matches several sessions.'
                  + ' This is NOT "0 waiting".')
                continue
              }
              if (resolved.kind === 'ok') readId = resolved.sessionId
            }
            const queued = await lifecycle.queuedCount(readId)
            // Say which queue, because there IS another one: input already
            // handed to a live agent waits in that agent's `inbox.nextTurn` and
            // is not counted here at all.
            lines.push('mailbox: ' + id + ' = ' + queued + ' message(s) waiting in the s2s mailbox.'
              + ' This does NOT count input already handed to a live agent — that waits in the target\'s own inbox.nextTurn (see the next line).')
            // ★ The OTHER queue, on the same surface (2026-11-29). Without this
            // line a reader saw `mailbox = 0` while messages genuinely sat in the
            // target's `inbox.nextTurn` — the exact mismatch that had a session
            // reported as healthy while two deliveries were stuck. Three states,
            // never collapsed: no live agent (nothing to read — NOT zero),
            // unreadable (no verdict), and a real count.
            const inbox = typeof broker.pendingFor === 'function'
              ? broker.pendingFor(readId)
              // A broker without this method (an older build, or a test double)
              // is "no reading", never "0 pending" — the same distinction the
              // unreadable branch below makes. Reading a missing capability as a
              // healthy zero is the defect this whole line exists to avoid.
              : { live: true as const }
            if (!inbox.live) {
              lines.push('inbox: ' + id + ' = no live agent, so there is no target inbox to read. This is NOT "0 pending".')
            } else if (inbox.pending === undefined) {
              lines.push('inbox: ' + id + ' = NOT READABLE (the live agent exposes no readable inbox). This is NOT "0 pending".')
            } else {
              lines.push('inbox: ' + id + ' = ' + inbox.pending.nextTurn + ' queued turn(s) + ' + inbox.pending.nextStep + ' next-step item(s) waiting on the target itself.'
                + ' A queued turn is consumed by whatever turn the host starts next — NOT one message per turn.')
            }
          }
        }

        // Reconcile exposure (T26). Without this the reconcile pass existed in
        // the code but nothing could run it, so `inboxed` rows silently stayed
        // `inboxed` forever and "tracked" looked like "delivered". Naming the
        // tool here is what makes the gap findable from the self-report.
        lines.push(ledgerAnswers
          ? 'reconcile: available via s2s_reconcile — rows advance from inboxed to landed only when the ' 
            + 'msgId is visible in the target\'s session log; until that pass runs, an inboxed row is NOT proof of delivery.'
          : 'reconcile: unavailable — it needs the ledger, which is not open, so deliveries cannot advance beyond what '
            + 'the target log itself shows (read them with s2s_history).')

        // T8-2: the log-read cache, readable without running a pass. Reading it
        // through `s2s_reconcile` would be self-defeating here — the act of
        // reconciling mutates the cache being inspected.
        if (ledgerAnswers) {
          const lc = ledger.logCacheStatus(sampledAt)
          lines.push('reconcile cache: ' + lc.sessions + ' session(s) cached, ' + lc.fresh + ' usable now'
            + (lc.oldestAgeMs === undefined ? '' : ' (oldest entry ' + Math.round(lc.oldestAgeMs / 1000) + 's old)')
            + ' — success TTL=' + (lc.successTtlMs / 1000) + 's, failure TTL=' + (lc.failureTtlMs / 1000)
            + 's. A failed read uses the shorter TTL on purpose, so a momentary outage recovers quickly.')
        }

        // ★ Schedule replay failures (G9, added 2026-10-26).
        //
        // `S2sScheduleService.load()` used to swallow a corrupt job file with
        // `catch { /* skip */ }` and read an unreadable directory as "no jobs".
        // Either way a scheduled prompt silently never fires. A logger line is
        // NOT enough on this host — the plugin logger is not persisted anywhere,
        // so after the fact there is no way to tell "never scheduled" from
        // "scheduled and lost". This line is the retrievable half of that trace.
        //
        // Reached via `ctx.get` (not the injected `schedule`) so the report is
        // available even when the schedule sub-plugin is mounted by a different
        // path; a diagnostic must never be the thing that breaks the tool.
        //
        // ★ AWAIT `ready` BEFORE READING. The mount-time replay is an un-awaited
        // Promise, so reading `loadErrors` straight after `ctx.get` reported an
        // empty array while a corrupt job file had in fact just been dropped —
        // measured 2026-10-26: 0 immediately after mount, 1 after 50 ms. That is
        // the one moment failures are most likely, so the un-awaited version
        // said "0 failed" exactly when the truth was "1 failed" (G9: a
        // diagnostic that can be read too early is a diagnostic that lies).
        {
          const scheduleSvc = ctx === undefined
            ? undefined
            : (function(): S2sScheduleService | undefined {
                try { return ctx.get('s2sSchedule') as S2sScheduleService | undefined } catch { return undefined }
              })()
          if (scheduleSvc !== undefined) {
            // A failed replay must not break the status tool: report the fault
            // instead of throwing, and still print the counts we do know.
            let readyFailed: string | undefined
            try {
              await scheduleSvc.ready
            } catch (error: unknown) {
              readyFailed = String(error)
            }
            const errs = scheduleSvc.loadErrors ?? []
            if (readyFailed !== undefined) {
              lines.push('schedule replay: UNKNOWN — the mount-time replay itself FAILED (' + readyFailed
                + '); any persisted job may be missing and this report cannot say which.')
            }
            lines.push(errs.length === 0
              ? 'schedule replay: 0 persisted job(s) failed to load in this process (absent/empty dir is normal).'
              : 'schedule replay: ' + errs.length + ' persisted job(s) FAILED to load — those prompts will NOT fire'
                + ' (process-scoped record; first 20 shown):')
            for (const e of errs.slice(0, 20)) lines.push('  ' + e)
          } else {
            // ★ G9 (measured on the live host, 2026-10-26 after a restart):
            // when the schedule sub-plugin is not mounted there is no service to
            // ask, and this whole block used to print NOTHING. The consequence is
            // exactly the confusion G9 forbids: a reader cannot tell
            //
            //     "the operator never configured a schedule block"   (benign)
            //   from
            //     "the schedule service failed to mount / this diagnostic broke"
            //                                                      (a real fault)
            //
            // `s2s_schedule` does say "not configured" in this state, but a
            // status report must stand on its own — the whole point of the trace
            // added above is that the plugin logger is not persisted, so the
            // status line is the only retrievable half. Staying silent built the
            // very "legal empty vs broken feature" pair we are trying to remove.
            //
            // ★★ AND THE TWO STATES ARE SEPARABLE, so we must not lump them.
            // `scheduleConfigured` is threaded down from the parent plugin, the
            // only place `config.schedule` exists. An earlier version of this
            // line admitted "this line alone cannot distinguish them" — honest,
            // but it threw away information that WAS available one level up.
            // A diagnostic that says "I cannot tell" when it could tell is a
            // weaker fault than a silent one, not a fix.
            lines.push(scheduleConfigured
              ? 'schedule replay: MOUNT FAILED — a `schedule` config block IS present, but no'
                + ' `s2sSchedule` service exists in this context, so the sub-plugin did not mount.'
                + ' This is a FAULT, not an unused feature: configured scheduled prompts will NOT fire.'
              : 'schedule replay: NOT CONFIGURED — no `schedule` config block is present, so there is'
                + ' nothing to replay. This is benign (an unused optional feature), not a fault.')
          }
        }

        // Sweep exposure (T24). The ledger arms a timer, but "armed" and
        // "achieving something" are different facts, and on a host without
        // `storageDomain` every tick returns early — so this line must report the
        // last attempt AND whether it could do anything. Without it the timer is
        // only provable by a unit test and could stop working unnoticed.
        if (ledger === undefined) {
          lines.push('sweep: no ledger is mounted, so no automatic sweep exists.')
        } else {
          const sw = ledger.sweepStatus
          if (!sw.armed) {
            lines.push('sweep: DISARMED (interval=' + sw.intervalMs + 'ms) — no automatic pass will run; '
              + 'rows advance only when s2s_reconcile is called by hand.')
          } else if (sw.last === undefined) {
            // The schedule is printed even with nothing to report yet: the
            // interval is 1h and the deadline 24h, so within a verification
            // window "armed, not yet due" and "never armed" would otherwise look
            // identical — both are simply a missing `last` (G9).
            lines.push('sweep: armed every ' + Math.round(sw.intervalMs / 1000) + 's, but has NOT run yet in this process '
              + '(nothing recorded since the last restart).'
              + (sw.nextSweepAt === undefined ? '' : ' Next pass due at ' + new Date(sw.nextSweepAt).toISOString() + '.')
              + ' A row may stay unreadable for ' + Math.round(sw.landedDeadlineMs / 3600000) + 'h before it is a zombie.')
          } else {
            const ageS = Math.round((sampledAt - sw.last.at) / 1000)
            const when = new Date(sw.last.at).toISOString()
            lines.push('sweep: armed every ' + Math.round(sw.intervalMs / 1000) + 's; last attempt ' + when
              + ' (' + ageS + 's ago), reconciled=' + sw.last.reconciled + ' expired=' + sw.last.expired
              // ★ 0a: "reconciled=8" used to describe the same 8 targets every
              // hour, permanently, because the window never moved. Reporting the
              // window size and where the next pass starts makes the rotation
              // checkable from outside instead of inferable from code.
              + ' window=' + String(sw.last.reconciled) + '/' + String(sw.window)
              + ' of ' + String(sw.targets) + ' target(s), next from #' + String(sw.nextSweepFrom)
              // ★ T22. `pruned` had NO consumer until this line existed: `tick()` computed
              // it, wrote it into `lastSweep`, and nothing ever read it — the exact
              // "implementation with zero call points" defect this project keeps hitting
              // (the same shape as `s2s_latest` before it was routed to a tool). A number
              // that is computed and never rendered is indistinguishable from one that is
              // never computed, to anyone reading this output.
              //
              // The wording separates the two reasons a zero can appear, because they are
              // different facts: `pruned 0` on a sweep that ran means "looked, found nothing
              // to remove", which is a measurement. It never means "retention is not wired".
              + ' pruned=' + sw.last.pruned
              + (sw.last.skipped
                ? ' — SKIPPED: the ledger is not open, so the sweep ran but could do nothing. The timer is alive; its effect is not.'
                : ' — executed against the store.')
              + (sw.nextSweepAt === undefined ? '' : ' Next pass due at ' + new Date(sw.nextSweepAt).toISOString() + '.')
              + ' A row may stay unreadable for ' + Math.round(sw.landedDeadlineMs / 3600000) + 'h before it is a zombie.')
          }
        }

        // ★ T19: the fallback retry pass, rendered for exactly the reason the sweep
        // line is (T24): a timer whose effect nobody can read is indistinguishable
        // from a timer that silently stopped.
        //
        // `skipped` carries the distinction a lone timestamp would merge — "the pass
        // ran and nothing was due" versus "the pass ran but the ledger is closed, so
        // due-ness cannot be decided at all". Without it an inert pass reads healthy.
        //
        // `waited` counts entries left in the mailbox because their backoff has not
        // elapsed. A NON-ZERO value here is the feature working, not a fault: it is
        // the backoff holding messages back on purpose. Zero means every pending
        // entry was due — which is why the wording says "waiting", not "stuck": the
        // distinction matters, since a counter that can only be read as "something is
        // wrong" would make correct behaviour look like a fault.
        if (lifecycle !== undefined) {
          // Guarded like `probe()` below, and for the same stated reason: a
          // diagnostic must never be the thing that breaks the tool it explains. A
          // test double or an older composition may not expose this method, and
          // throwing here would take down all of `s2s_status` — the one place you
          // would look to find out why retries are not happening.
          //
          // The degradation is loud rather than silent (G9): it says the field is
          // unavailable instead of omitting the line, so "no retry line because
          // nothing is configured" and "no retry line because the method is missing"
          // stay distinguishable.
          const retry = typeof lifecycle.getLastRetryStatus === 'function' ? lifecycle.getLastRetryStatus() : undefined
          if (typeof lifecycle.getLastRetryStatus !== 'function') {
            lines.push('retry: UNAVAILABLE — this lifecycle service does not expose retry status, so the fallback pass cannot be observed from here.')
          } else if (retry === undefined) {
            lines.push('retry: the fallback pass is armed (' + Math.round(LEDGER_LIMITS.retryIntervalMs / 1000)
              + 's) but has NOT run yet in this process (nothing recorded since the last restart).')
          } else {
            lines.push('retry: last pass ' + new Date(retry.at).toISOString()
              + ', mail-holding sessions=' + retry.sessions + ' drained=' + retry.drained
              + (retry.skipped === undefined
                ? ' — due-ness decided against the ledger.'
                : ' — SKIPPED: the ledger is not open, so due-ness cannot be decided and the pass did nothing. The timer is alive; its effect is not.')
              + ' Waiting on backoff: ' + retry.waited + ' entr(y/ies) left in the mailbox because their retry is not due yet.')
          }
        }
        // ★ Ledger handshake diagnostics.
        //
        // Two fixes failed on the real host while every local model passed. A
        // single reading per round could not separate the remaining causes, so
        // this prints a SERIES and the one discriminator that matters: whether
        // the service implementation exists but is gated off (lifecycle) versus
        // never being reachable at all. This tool's own execution is the fourth
        // lifecycle point — the one where `tools.ts` is known to succeed.
        //
        // Guarded on `ctx` because a diagnostic must never be the thing that
        // breaks the tool it is meant to explain — a harness that builds the
        // tools without a context still has to be able to ask for status.
        {
          recordProbe(ctx, undefined, 'tools-first-execution')
          const d = ledgerDiagnostics
          const probe = function(name: string): string {
            if (ctx === undefined) return 'n/a (no ctx)'
            try {
              return ctx.get(name) === undefined ? 'undefined' : 'PRESENT'
            } catch (error: unknown) {
              return 'THREW(' + String(error) + ')'
            }
          }
          const hubProbe = (function(): string {
            if (ctx === undefined) return 'n/a (no ctx)'
            try {
              const hub = ctx.get('storage') as { domain?: unknown } | undefined
              return hub === undefined ? 'no storage hub' : (hub.domain === undefined ? 'undefined' : 'PRESENT')
            } catch (error: unknown) {
              return 'THREW(' + String(error) + ')'
            }
          })()
          lines.push('handshake: register=' + String(d.injectRegistered === true)
            + ' fired=' + String(d.injectFired ?? 0)
            + (d.injectFiredAt === undefined ? '' : ' at=' + new Date(d.injectFiredAt).toISOString())
            + ' outerLedgerVisible=' + String(d.outerLedgerVisible)
            + ' callbackLedgerVisible=' + String(d.callbackLedgerVisible)
            + ' openCalled=' + String(d.openCalled === true)
            + ' openOk=' + String(d.openSucceeded === true)
            + (d.openError === undefined ? '' : ' openError=' + d.openError)
            + (d.domainReleaseError === undefined ? '' : ' domainReleaseError=' + d.domainReleaseError)
            + ' domainReleased=' + String(d.domainReleasedCount ?? 0)
            + ' domainAcquired=' + String(d.domainAcquiredCount ?? 0)
            + ' mountedInstances=' + String(d.mountedInstances ?? 0)
            + '  |  live probes: ctx.get(storageDomain)=' + probe('storageDomain')
            + ' ctx.get(storage)=' + probe('storage')
            + ' storage.domain=' + hubProbe)

          // The cold-start clock. Rendered as ISO so it can be compared against
          // the host process's Start time by eye; the criterion itself is
          // procStart <= openCalledAt <= openSucceededAt < firstS2sToolCallAt.
          // `firstS2sToolCallAt` is sampled on the tool pipeline, NOT here — a
          // stamp written by this handler would be produced by the act of
          // reading it, which is the observer effect this replaced.
          const iso = function(ms: number | undefined): string {
            return ms === undefined ? 'n/a' : new Date(ms).toISOString()
          }
          const order = (function(): string {
            const p = d.procStart
            const c = d.openCalledAt
            const s = d.openSucceededAt
            const f = d.firstS2sToolCallAt
            if (p === undefined || c === undefined || s === undefined) return 'incomplete'
            if (f === undefined) {
              // Distinguish "no call yet" from "the sampler never attached": the
              // latter would otherwise look identical forever, which is how the
              // first version of this sampler failed silently on the real host.
              if (d.toolCallSamplerAttached !== true) {
                return 'unknown (the tool-call sampler is NOT attached'
                  + (d.toolCallSamplerError === undefined ? '' : ': ' + d.toolCallSamplerError) + ')'
              }
              return 'unknown (no s2s_* tool call observed yet)'
            }
            const monotone = p <= c && c <= s
            const cold = s < f
            return 'procStart<=openCalledAt<=openSucceededAt=' + String(monotone)
              + ' openSucceededAt<firstS2sToolCallAt=' + String(cold)
              + ((monotone && cold) ? ' => COLD-START-OK' : ' => COLD-START-NOT-PROVEN')
          })()
          lines.push('handshake-clock: procStart=' + iso(d.procStart)
            + ' openCalledAt=' + iso(d.openCalledAt)
            + ' openOkAt=' + iso(d.openSucceededAt)
            + ' firstS2sToolCallAt=' + iso(d.firstS2sToolCallAt)
            + (d.firstS2sToolCallName === undefined ? '' : ' (' + d.firstS2sToolCallName + ')')
            + ' injectFiredAt=' + iso(d.injectFiredAt)
            + ' sampler=' + (d.toolCallSamplerAttached === true
              ? 'attached'
              : 'NOT-ATTACHED' + (d.toolCallSamplerError === undefined ? '' : '(' + d.toolCallSamplerError + ')')))
          lines.push('handshake-coldstart: ' + order)
          // T13 / I2. TWICE two-sided, and the second way is easy to miss.
          //
          // First: `reset 0` alone cannot distinguish "nothing was interrupted" from
          // "the self-check never ran", so the failure field and the not-yet-run case
          // are printed separately instead of collapsing into the same zero.
          //
          // Second: the line carries TWO counts and they measure different things.
          // `reset` is how many rows were rescued out of `delivering`; `reconciledRows`
          // is how many rows were re-judged against their target logs. The second name
          // carries its unit because {@link S2sLedger.tick} reports a `reconciled` that
          // counts SESSIONS — a bare `reconciled` here would be a second number of the
          // same name that cannot be compared with the first, and nobody would notice.
          //
          // ★ `reconciledRows` counts rows JUDGED, not rows found landed. A row whose
          // target log is unreadable is judged too (and stamped `unreadableSince`,
          // starting the same 24 h deadline a periodic sweep starts), so a non-zero
          // value here can still end in `dead_letter`. That is why the wording says
          // "judged" and never "confirmed".
          //
          // The plan (L1497) settles what that job is: T13 re-judges rows that never
          // landed by REUSING T7's `reconcile()`, and T7 is its hard prerequisite. It
          // has nothing to do with the retry half — an earlier revision of this comment
          // claimed it did, and that was wrong.
          lines.push('startup-self-check: ' + (d.interruptedResetError !== undefined
            ? 'FAILED (' + d.interruptedResetError + ') — rows stuck in `delivering` will NOT be retried'
            : d.interruptedReset === undefined
              ? 'NOT RUN YET (the ledger has not opened)'
              : 'reset ' + d.interruptedReset + ' row(s) `delivering` -> `queued` '
                + '— the two counts measure different things: `reset ' + d.interruptedReset
                + '` count(s) rows rescued from `delivering` (a MEASUREMENT — nothing was '
                + 'stuck this time); `reconciledRows '
                + (d.interruptedReconciledRows === undefined
                  ? 'UNDEFINED` means the second job has not reported at all'
                  : d.interruptedReconciledRows + '` count(s) rows RE-JUDGED against their '
                    + 'target logs. Judged is not confirmed: an unreadable log is judged '
                    + 'too, and starts the same 24 h deadline a sweep would')
                + '. That job reuses reconcile() per plan L1497 (T7 is its prerequisite).'))

          // The series. Each row answers "can we see the ledger here, and if not,
          // does the implementation exist anyway, and what state is its fiber in".
          // `implPresent=true` + `selfGet=false` ⇒ registered but gated (lifecycle).
          // `implPresent=false` ⇒ never reachable on this store (a different problem).
          const rows = d.probes ?? []
          if (rows.length === 0) {
            lines.push('handshake-series: (no readings recorded)')
          } else {
            for (const r of rows) {
              lines.push('handshake-series: ' + r.via
                + ' selfGet=' + String(r.selfGet)
                + ' childGet=' + String(r.childGet)
                + ' implPresent=' + String(r.implPresent)
                + ' implFiberState=' + String(r.implFiberState)
                + ' selfFiberState=' + String(r.selfFiberState))
            }
          }
        }

        return { text: lines.join('\n') }
      },
    }),
    defineTool({
      name: 's2s_expectations',
      description: 'List request/reply expectations (C2). Shows the reply OBSERVATION and the expectation LIFECYCLE as two separate readings: an `inferred` candidate is printed as a candidate and does NOT close the wait or stop the timeout; only an explicit link whose reply is confirmed landed in your own log shows `status=replied`. Use this instead of opening the peer session to find out whether a request was answered.',
      parameters: {
        request_id: { type: 'string', description: 'Optional: one request id from a send receipt.' },
        session_id: { type: 'string', description: 'Optional: only expectations addressed to this session.' },
        cancel: { type: 'boolean', description: 'With request_id: cancel that expectation (the requester stops waiting). Needed to resolve an `ambiguous` inference — inference refuses to guess between several open requests, so one stale probe otherwise blocks later inference for that pair. A `replied` expectation is refused: cancelling would erase a confirmed answer.' },
      },
      output: OUTPUT,
      execute: async function(args) {
        const asOf = new Date().toISOString()
        const expectLedger = deps.ledger
        if (expectLedger === undefined || !expectLedger.isOpen) {
          return { text: 's2s_expectations: the ledger is not open on this host, so there is no expectation table to read. This is NOT "no expectations recorded". (as of ' + asOf + ')' }
        }
        if (typeof (expectLedger as { queryExpectations?: unknown }).queryExpectations !== 'function') {
          return { text: 's2s_expectations: this ledger carries no expectation store (no queryExpectations), so the feature is UNAVAILABLE here. This is NOT "no expectations recorded". (as of ' + asOf + ')' }
        }
        if (args.cancel === true) {
          if (args.request_id === undefined) {
            return { text: 's2s_expectations: `cancel` needs a request_id — cancelling is never implicit.' }
          }
          if (typeof (expectLedger as { cancelExpectation?: unknown }).cancelExpectation !== 'function') {
            return { text: 's2s_expectations: this ledger cannot cancel (no cancelExpectation). Nothing was cancelled.' }
          }
          const outcome = await expectLedger.cancelExpectation(args.request_id, Date.now())
          const explanation = outcome.outcome === 'cancelled'
            ? 'cancelled — the requester no longer waits, and the row is out of inference candidacy and overdue accounting.'
            : outcome.outcome === 'already-cancelled'
              ? 'already cancelled — nothing changed.'
              : outcome.outcome === 'replied'
                ? 'REFUSED: this expectation already carries an explicit reply; cancelling would erase a confirmed answer.'
                : 'not found: no expectation with that requestId.'
          return { text: 's2s_expectations: ' + args.request_id + ' → ' + outcome.outcome + '. ' + explanation + '\n(as of ' + asOf + ')' }
        }
        const rows = await expectLedger.queryExpectations({
          ...(args.request_id === undefined ? {} : { requestId: args.request_id }),
          ...(args.session_id === undefined ? {} : { toSessionId: args.session_id }),
        })
        if (rows.length === 0) {
          return { text: 's2s_expectations: no expectations recorded' + (args.request_id === undefined ? '' : ' for requestId=' + args.request_id) + '. (as of ' + asOf + ')\nA request is only recorded when its sender used `expect_reply: true`.' }
        }
        const lines: string[] = ['s2s_expectations: ' + rows.length + ' record(s), oldest first (as of ' + asOf + ')']
        for (const record of rows) {
          const requestRow = await expectLedger.get(record.msgId)
          const linkedId = record.explicitReplyMsgId ?? record.inferredReplyMsgId ?? undefined
          const replyRow = linkedId === undefined ? undefined : await expectLedger.get(linkedId)
          const view = computeExpectationStatus(record, {
            now: Date.now(),
            requestLanded: requestRow?.status === 'landed',
            // `undefined` when the linked row is missing: "could not read" is not
            // "not landed", and the view keeps those apart.
            replyLanded: linkedId === undefined ? undefined : replyRow === undefined ? undefined : replyRow.status === 'landed',
          })
          lines.push('')
          for (const line of describeExpectation(view)) lines.push(line)
          // issue #4: make "which board answer counts" explicit instead of leaving
          // the latest-wins rule to be inferred from a single msgId.
          for (const line of describeBoardHistory(record)) lines.push(line)
          // C3: the notification task is the evidence behind "a notice was sent".
          // Shown per record so a delivered notice and a still-pending one differ.
          if (typeof (expectLedger as { queryNotifications?: unknown }).queryNotifications === 'function') {
            const tasks = await expectLedger.queryNotifications({ requestId: record.requestId })
            for (const task of tasks) lines.push('notification: ' + describeNotificationLine(task))
          } else if (record.notificationId != null) {
            lines.push('notification: ' + record.notificationId + ' (this ledger carries no task table — delivery state unreadable)')
          }
        }
        return { text: lines.join('\n') }
      },
    }),
    defineTool({
      name: 's2s_reconcile',
      description: 'Advance tracked deliveries for a target from `inboxed` to `landed` by checking whether they actually appear in that target\'s session log. A row is only `landed` once its msgId is visible in the log; this is the step that turns "written into the inbox" into "delivered". Safe to call repeatedly: progress is monotonic and terminal rows are never revived.',
      parameters: {
        name: { type: 'string', description: 'Target session title.' },
        session_id: { type: 'string', description: 'Exact session id.' },
        use_cache: { type: 'boolean', description: 'Honour the short-lived log-read cache (default true). Pass false to force a fresh read of the target log.' },
      },
      output: OUTPUT,
      execute: async function(args) {
        if (ledger === undefined) return { text: 'No ledger is mounted, so there is nothing to reconcile: delivery state is not being tracked in this process.' }
        if (!ledger.isOpen) return { text: 'The ledger is mounted but NOT OPEN, so delivery state is not being tracked and there is nothing to reconcile. Run s2s_status and read its `handshake:` line for why it failed (do not assume the host lacks a store — `storageDomain` is present here).' }
        const resolved = (args.name !== undefined || args.session_id !== undefined) ? await resolve(args.name, args.session_id) : { kind: 'err' as const, reason: 'Provide a name or session_id.' }
        if (resolved.kind === 'err') return { text: resolved.reason }
        if (resolved.kind !== 'ok') return { text: displayResolve(resolved) }
        const result = await ledger.reconcile(resolved.sessionId, {
          ...(args.use_cache === undefined ? {} : { useCache: args.use_cache }),
        })
        const label = labelOf(resolved)
        const head = result.unreadable
          ? 'Could NOT read the session log for "' + label + '": ' + result.examined + ' tracked row(s) examined, none advanced. The log being unreadable is NOT evidence that nothing landed — the rows keep their previous status and are marked as awaiting a readable log.'
          : result.landed === 0
            ? 'Read the session log for "' + label + '": ' + result.examined + ' tracked row(s) examined, none newly landed.'
            : 'Advanced ' + result.landed + ' of ' + result.examined + ' tracked row(s) for "' + label + '" to landed.'
        // ★ A skip is neither a landing nor a pending wait, and must not be
        // folded into either count. Before this line the two facts were
        // indistinguishable in the output: a row the target had skipped looked
        // exactly like one still queued (both "examined, not landed").
        const skipNote = result.skipped > 0
          ? ' ' + result.skipped + ' of them were judged SKIPPED (the target log moved past them without ever carrying their msgId), so they are now legacy_unverifiable and will not land.'
          : ''
        const detail = [
          'examined=' + result.examined,
          'landed=' + result.landed,
          'skipped=' + result.skipped,
          // ★ 0b: "N visible" alone could not distinguish a complete scan from a
          // truncated one, and reconcile treated the truncated list as the whole
          // truth — which is how rows whose delivery sat past the window stayed
          // `inboxed` forever with no visible reason. When the window was hit the
          // count is printed as well, so the reading says "I stopped early"
          // instead of implying "that is all there is".
          'log=' + (result.unreadable
            ? 'UNREADABLE'
            : 'readable (' + (result.seenInLog ?? 0) + ' deliver(ies) visible'
              + ((result.droppedInLog ?? 0) > 0
                ? ', ' + String(result.droppedInLog) + ' older deliver(ies) OUTSIDE the scan window — raise LOG_SCAN_LIMIT'
                : '')
              + ')'),
          // T8-2: the two facts must not be conflated. `cache=` is what the CALLER
          // asked for; `cacheHit`/`logReads` are what the pass actually did. A
          // caller can honour the cache and still miss, so `cache=honoured` was
          // never evidence of a hit — it was once read that way and gave a wrong
          // answer. Both are printed so the difference is visible.
          'cache=' + (args.use_cache === false ? 'bypassed' : 'honoured'),
          'cacheHit=' + (result.cacheHit ? 'hit' : 'miss'),
          'logReads=' + result.logReads,
        ]
        return { text: head + skipNote + '\n' + detail.join('  ') }
      },
    }),
    defineTool({
      name: 's2s_history',
      description: 'Recent messages for a session, merged from every durable source. The ledger is authoritative when it is open; the target\'s session log is read as the fallback that survives a restart without a storage backend. Each line names its source, and a source that answered with nothing says so rather than looking like "no messages".',
      parameters: {
        name: { type: 'string', description: 'Target session title.' },
        session_id: { type: 'string', description: 'Exact session id.' },
        limit: { type: 'number', description: 'Max messages (default 50).' },
      },
      output: OUTPUT,
      execute: async function(args) {
        const resolved = (args.name !== undefined || args.session_id !== undefined) ? await resolve(args.name, args.session_id) : { kind: 'err' as const, reason: 'Provide a name or session_id.' }
        if (resolved.kind === 'err') return { text: resolved.reason }
        if (resolved.kind !== 'ok') return { text: displayResolve(resolved) }
        // T11: the durable read path. `broker.history` is process-scoped and a
        // restart empties it, which used to make "nothing was ever sent" and
        // "everything was lost at restart" print identically.
        const memory = broker.history(resolved.sessionId, { limit: 200 }).map(function(r) {
          return { msgId: r.msgId, from: r.from, at: r.createdAt, ...(r.replyTo === undefined ? {} : { replyTo: r.replyTo }), preview: r.text.slice(0, 160), source: 'memory' as const }
        })
        const result = await readHistory(ctx, resolved.sessionId, {
          ...(ledger === undefined ? {} : { ledger: ledger }),
          memory: memory,
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        })
        const provenance = 'sources: ' + result.sources.map(function(s) {
          return s.name + '=' + (s.ok ? String(s.count) : 'UNAVAILABLE(' + s.note + ')')
        }).join(', ')
        if (result.entries.length === 0) {
          return { text: 'No messages found for "' + labelOf(resolved) + '".\n' + provenance }
        }
        const lines = result.entries.map(function(e) {
          const when = new Date(e.at).toISOString()
          const id = e.msgId === undefined ? '' : ' msgId=' + e.msgId
          return '[' + when + '] (' + e.source + ') ' + e.from + id + ' -> ' + e.preview
        })
        return { text: lines.join('\n') + '\n' + provenance }
      },
    }),
    defineTool({
      name: 's2s_schedule',
      description: 'Schedule a prompt to be injected into a session on a timer. action=list lists jobs; create (every_seconds periodic, or at_iso one-shot) schedules; cancel (job_id) removes one.',
      parameters: {
        action: { type: 'string', required: true, description: 'list | create | cancel' },
        text: { type: 'string', description: 'Prompt text to inject (create).' },
        every_seconds: { type: 'number', description: 'Periodic interval in seconds (create); <300 collapses to a one-shot at now+interval.' },
        at_iso: { type: 'string', description: 'One-shot ISO instant (create).' },
        session_id: { type: 'string', description: 'Target session (default: this session).' },
        job_id: { type: 'string', description: 'Job id to cancel.' },
      },
      output: OUTPUT,
      execute: async function(args, exec) {
        if (schedule === undefined) return { text: 's2s schedule is not configured: add a schedule config block to enable scheduled injection.' }
        if (args.action === 'list') {
          const jobs = await schedule.list()
          if (jobs.length === 0) return { text: 'No scheduled jobs.' }
          return { text: jobs.map(function(j) { return '- ' + j.id + ' [' + shortId(j.targetSessionId) + '] ' + (j.everySeconds !== undefined ? 'every ' + j.everySeconds + 's' : 'at ' + (j.atIso ?? '')) + (j.enabled ? '' : ' (disabled)') }).join('\n') }
        }
        if (args.action === 'create') {
          if (args.text === undefined || args.text.length === 0) return { text: 'create needs a text.' }
          const target = args.session_id ?? String(exec.agent?.id ?? '')
          if (target.length === 0) return { text: 'create needs a session_id (or run from a session).' }
          const job = await schedule.create({
            targetSessionId: target,
            text: args.text,
            ...(args.every_seconds === undefined ? {} : { everySeconds: args.every_seconds }),
            ...(args.at_iso === undefined ? {} : { atIso: args.at_iso }),
          })
          return { text: 'Scheduled ' + job.id + ' -> ' + target + ' ' + (job.everySeconds !== undefined ? 'every ' + job.everySeconds + 's' : 'at ' + (job.atIso ?? '')) + '.' }
        }
        if (args.action === 'cancel') {
          if (args.job_id === undefined || args.job_id.length === 0) return { text: 'cancel needs a job_id.' }
          const ok = await schedule.cancel(args.job_id)
          return { text: ok ? 'Cancelled ' + args.job_id + '.' : 'No job ' + args.job_id + '.' }
        }
        return { text: 'action must be list | create | cancel.' }
      },
    }),
    defineTool({
      name: 's2s_inbox',
      description: 'See, or withdraw, messages still QUEUED in the plugin mailbox — the one place a queued message is still ours. A message only lands there when the target is dormant or `autoResume` is deny; once it is handed to a live session it lives in that session\'s inbox and is out of reach. `list` prints the hand-over order (high, then normal, then low; arrival order inside one priority) with age and mode. `withdraw` removes one queued message and cancels its ledger row; for a message that was already handed over it refuses with S2S_NOT_RETRACTABLE and says which state it is in, rather than reporting a withdrawal that did not happen.',
      parameters: {
        action: { type: 'string', required: true, description: 'list | withdraw' },
        session_id: { type: 'string', description: 'Whose mailbox to read (default: this session).' },
        msg_id: { type: 'string', description: 'withdraw only: the msgId from the send receipt, or from a previous list.' },
      },
      output: OUTPUT,
      execute: async function(args, exec) {
        if (lifecycle === undefined) return { text: 's2s inbox needs the lifecycle block (the mailbox lives there): add a lifecycle config block.' }
        const target = args.session_id === undefined || args.session_id.length === 0 ? String(exec.agent?.id ?? '') : args.session_id
        if (target.length === 0) return { text: 's2s_inbox needs a session_id (or run it from a session).' }
        if (args.action === 'list') {
          const entries = await lifecycle.queuedFor(target)
          if (entries.length === 0) {
            return { text: 's2s_inbox: nothing queued for ' + shortId(target) + '. A message that was already handed over is not in the mailbox — its state is in s2s_status (delivery:) or s2s_reconcile.' }
          }
          const rank = { high: 0, normal: 1, low: 2 } as const
          const ordered = entries.slice().sort(function(a, b) {
            return rank[entryPriority(a)] - rank[entryPriority(b)] || a.createdAt - b.createdAt
          })
          const now = Date.now()
          const lines = ordered.map(function(entry) {
            const ageSeconds = Math.max(0, Math.round((now - entry.createdAt) / 1000))
            return '- ' + entry.msgId + '  from ' + entry.from + '  priority=' + entryPriority(entry) + '  mode=' + (entry.mode ?? 'queue') + '  queued ' + ageSeconds + 's ago'
          })
          return { text: 's2s_inbox: ' + ordered.length + ' queued for ' + shortId(target) + ' — hand-over order: high, then normal, then low; arrival order inside one priority.\n' + lines.join('\n') }
        }
        if (args.action === 'withdraw') {
          if (args.msg_id === undefined || args.msg_id.length === 0) return { text: 'withdraw needs a msg_id.' }
          if (args.session_id === undefined || args.session_id.length === 0) {
            // The mailbox belongs to the RECIPIENT. Defaulting to the caller made
            // every withdraw look in the wrong directory, find nothing, and then
            // promise a hand-over that could not happen.
            return { text: 'withdraw needs session_id — the mailbox belongs to the RECIPIENT session (the one you sent to), not to you. Pass the same session_id you addressed in s2s_message.' }
          }
          const mailboxOwner = args.session_id
          // The ledger answers first: it is the only surface that knows whether the
          // message already left the mailbox. Removing the file before asking would
          // turn "too late" into "nothing was there", and a caller could not tell
          // the two apart afterwards.
          if (ledger !== undefined && ledger.isOpen) {
            const cancelled = await ledger.cancel(args.msg_id, 'withdrawn through s2s_inbox')
            if (cancelled.outcome === 'not-cancellable') {
              if (cancelled.status === 'inboxed' || cancelled.status === 'landed' || cancelled.status === 'consumed') {
                throw new S2sError('[S2S_NOT_RETRACTABLE] ' + args.msg_id + ' is already `' + cancelled.status + '`: it left the mailbox and sits in the target\'s inbox. Taking it back would mean writing into that queue, which this plugin never does — it cannot be withdrawn.', 'S2S_NOT_RETRACTABLE')
              }
              // Terminal for another reason (cancelled / dead_letter /
              // legacy_unverifiable). Saying "it left the mailbox" here would be
              // false — these rows are exactly the ones whose file is KEPT. It can
              // no longer be delivered, so removing the file is cleanup, and the
              // row state is already terminal: nothing is being claimed.
              const cleaned = await lifecycle.withdrawQueued(mailboxOwner, args.msg_id)
              return { text: 's2s_inbox: ' + args.msg_id + ' is already terminal (`' + cancelled.status + '`), so it can no longer be delivered' + (cleaned ? '; removed the leftover file from ' + shortId(mailboxOwner) + '\'s mailbox' : '; no leftover file was in ' + shortId(mailboxOwner) + '\'s mailbox') + '. The ledger row is unchanged.' }
            }
            if (cancelled.outcome === 'conflict') {
              return { text: 's2s_inbox: the ledger row for ' + args.msg_id + ' changed while this withdraw ran (concurrent writer), so NOTHING was removed. Retry; the file is still in ' + shortId(mailboxOwner) + '\'s mailbox.' }
            }
            if (cancelled.outcome === 'not-found') {
              // No row to cancel (untracked send, or the ledger was closed at send
              // time). The file is still the authority for "is it queued".
              const cleaned = await lifecycle.withdrawQueued(mailboxOwner, args.msg_id)
              return { text: cleaned
                ? 'Withdrew ' + args.msg_id + ' from ' + shortId(mailboxOwner) + '\'s mailbox. The ledger has no row for it, so there was nothing to cancel.'
                : 's2s_inbox: no queued file for ' + args.msg_id + ' in ' + shortId(mailboxOwner) + '\'s mailbox, and no ledger row either — nothing to withdraw.' }
            }
            const removed = await lifecycle.withdrawQueued(mailboxOwner, args.msg_id)
            return { text: removed
              ? 'Withdrew ' + args.msg_id + ': removed its file from ' + shortId(mailboxOwner) + '\'s mailbox and cancelled its ledger row.'
              : 'Cancelled the ledger row for ' + args.msg_id + '; there was no file left to remove in ' + shortId(mailboxOwner) + '\'s mailbox (an earlier withdraw may have taken it) — check s2s_status delivery: if it was handed over, the row would not have been cancellable.' }
          }
          // Ledger registered but not open: the documented degradation is file-only,
          // and the receipt must say that the row state was NOT touched.
          const removed = await lifecycle.withdrawQueued(mailboxOwner, args.msg_id)
          return { text: removed
            ? 'Withdrew ' + args.msg_id + ' from ' + shortId(mailboxOwner) + '\'s mailbox. The ledger was not open, so its row state is unchanged — it may still read as queued.'
            : 's2s_inbox: no queued file for ' + args.msg_id + ' in ' + shortId(mailboxOwner) + '\'s mailbox. The ledger was not open, so nothing could be checked either way.' }
        }
        return { text: 'action must be list | withdraw.' }
      },
    }),
    defineTool({
      name: 's2s_board',
      description: 'Shared blackboard for sessions: post a durable note, read the board, or close a post. Ported from dsh-call-session so a session can leave state where another session will look, instead of hoping a message survives a queue. `post` with `request_id` is the reply-return loop: the posting side names the request it answers, the post is the durable artifact, and the requester\'s expectation closes on it — no attribution guess (that was measured impossible: 688 turns, only 2% one-in-one-out). Topics are namespaced; telemetry:, call: and sys: are reserved.',
      parameters: {
        action: { type: 'string', required: true, description: 'post | list | read | close' },
        topic: { type: 'string', description: 'post/list: namespaced topic, e.g. "task:build". Reserved prefixes telemetry:/call:/sys: are refused.' },
        content: { type: 'string', description: 'post: the note body.' },
        request_id: { type: 'string', description: 'post: the requestId this post answers. Presence closes that expectation for the requester (the reply-return loop).' },
        post_id: { type: 'string', description: 'close: the post to archive.' },
        limit: { type: 'number', description: 'list: newest-first cap (default 20, max 100).' },
        expected_rev: { type: 'string', description: 'post/close: the rev this write was based on. A stale value is refused instead of overwriting another writer.' },
        path: { type: 'string', description: 'Optional board file path (default ~/.dsh/s2s/board.json).' },
      },
      output: OUTPUT,
      execute: async function(args, exec) {
        const boardPath = args.path !== undefined && args.path.length > 0 ? args.path : join(homedir(), '.dsh', 's2s', 'board.json')
        const board = new S2sBoard(boardPath)
        if (args.action === 'read') {
          const state = await board.read()
          return { text: 's2s_board: ' + state.posts.length + ' post(s) in ' + boardPath + (state.warning === undefined ? '' : ' (' + state.warning + ')') + ' — rev=' + (await board.rev()).slice(0, 12) }
        }
        if (args.action === 'list') {
          const posts = await board.list({ ...(args.topic === undefined ? {} : { topic: args.topic }), ...(args.limit === undefined ? {} : { limit: args.limit }) })
          if (posts.length === 0) return { text: 's2s_board: no posts' + (args.topic === undefined ? '' : ' for topic ' + args.topic) + '.' }
          const lines = posts.map(function(post) {
            const body = post.content.replace(/\s+/g, ' ').slice(0, 100)
            return '- ' + post.id + '  [' + post.topic + ']  ' + (post.author ?? '-') + (post.requestId === undefined ? '' : '  answers="' + post.requestId + '"') + '\n    ' + body
          })
          return { text: 's2s_board: ' + posts.length + ' post(s), newest first.\n' + lines.join('\n') }
        }
        if (args.action === 'post') {
          if (args.topic === undefined || args.content === undefined) return { text: 'post needs topic and content.' }
          const outcome = await board.post({
            topic: args.topic,
            content: args.content,
            ...(exec.agent?.id === undefined ? {} : { author: String(exec.agent.id) }),
            ...(args.request_id === undefined ? {} : { requestId: args.request_id }),
            ...(args.expected_rev === undefined ? {} : { expectedRev: args.expected_rev }),
          })
          if (isBoardRefusal(outcome)) return { text: 's2s_board: post refused (' + outcome.reason + ') — nothing was written.' }
          let closure = ''
          if (args.request_id !== undefined && ledger !== undefined && ledger.isOpen) {
            const linked = await ledger.linkBoardReply(args.request_id, outcome.id, Date.now())
            closure = linked.outcome === 'linked'
              ? ' That request is now closed as replied(board).'
              : linked.outcome === 'already-linked'
                ? ' That request was already linked to this post.'
                : linked.outcome === 'cancelled'
                  ? ' That request was already cancelled, so the post answers nothing.'
                  : ' No expectation matches that request_id, so nothing was closed.'
          }
          return { text: 'Posted ' + outcome.id + ' to [' + outcome.topic + '] (rev ' + (await board.rev()).slice(0, 12) + ').' + closure }
        }
        if (args.action === 'close') {
          if (args.post_id === undefined) return { text: 'close needs post_id.' }
          const outcome = await board.close(args.post_id, args.expected_rev === undefined ? {} : { expectedRev: args.expected_rev })
          if (isBoardRefusal(outcome)) return { text: 's2s_board: close refused (' + outcome.reason + ') — nothing changed.' }
          return { text: 'Closed ' + args.post_id + ' (archived, not deleted).' }
        }
        return { text: 'action must be post | list | read | close.' }
      },
    }),
    defineTool({
      name: 's2s_batch',
      description: 'Collect N results from N sessions and wake the owner ONCE (issue #5). `open` registers the expected members and a deadline; `submit` stores a result on the board topic `batch:<id>` WITHOUT sending any message; `status` reads progress and concludes a batch whose deadline has passed. Concluding atomically claims one notification and queues it through the same at-least-once channel as expectation notices. This exists because N delivered messages are N separate model turns: the transport cannot merge them, so collection has to happen before delivery. `collected` means stored and readable, never that the work was reviewed.',
      parameters: {
        action: { type: 'string', required: true, description: 'open | submit | status' },
        key: { type: 'string', description: 'open: your own task key. (owner, key) identifies the collection, so a retry reuses it.' },
        members: { type: 'string', description: 'open: comma-separated real session ids expected to submit.' },
        timeout_seconds: { type: 'number', description: 'open: collection window (default 3600).' },
        title: { type: 'string', description: 'open: optional short title shown in the notification.' },
        batch_id: { type: 'string', description: 'submit/status: the batch to write to or read.' },
        text: { type: 'string', description: 'submit: the result body (stored as a board post, not sent as a message).' },
        path: { type: 'string', description: 'Optional board file path (default ~/.dsh/s2s/board.json).' },
      },
      output: OUTPUT,
      execute: async function(args, exec) {
        if (ledger === undefined || !ledger.isOpen) return { text: 's2s_batch: the ledger is not open, so a batch has nowhere durable to live.' }
        const boardPath = args.path !== undefined && args.path.length > 0 ? args.path : join(homedir(), '.dsh', 's2s', 'board.json')
        const board = new S2sBoard(boardPath)
        const me = exec.agent?.id === undefined ? undefined : String(exec.agent.id)
        if (args.action === 'open') {
          if (me === undefined) return { text: 'open needs a calling session.' }
          if (args.key === undefined || args.members === undefined) return { text: 'open needs key and members.' }
          const members = args.members.split(',').map(function(part) { return part.trim() }).filter(function(part) { return part.length > 0 })
          if (members.length === 0) return { text: 'open needs at least one member.' }
          if (members.length > MAX_BATCH_MEMBERS) return { text: 'open refused: at most ' + MAX_BATCH_MEMBERS + ' members.' }
          const opened = await ledger.openBatch({
            ownerSessionId: me,
            key: args.key,
            members,
            ...(args.timeout_seconds === undefined ? {} : { timeoutMs: Math.max(1, args.timeout_seconds) * 1000 }),
            ...(args.title === undefined ? {} : { title: args.title }),
            now: Date.now(),
          })
          if (opened.outcome === 'conflict') return { text: 's2s_batch: refused — an open batch already uses key "' + args.key + '" with a DIFFERENT member list. Close it or use another key.' }
          const batch = opened.batch!
          return { text: 's2s_batch: ' + opened.outcome + ' ' + batch.batchId + ' — ' + batch.members.length + ' member(s), deadline ' + new Date(batch.deadlineAt).toISOString() + '.\nTell each member to submit with s2s_batch {action:"submit", batch_id:"' + batch.batchId + '", text:"…"}; they do NOT need to message you back.' }
        }
        if (args.batch_id === undefined) return { text: args.action + ' needs batch_id.' }
        const batch = await ledger.getBatch(args.batch_id)
        if (batch === undefined) return { text: 's2s_batch: no batch ' + args.batch_id + '.' }
        if (args.action === 'submit') {
          if (me === undefined) return { text: 'submit needs a calling session.' }
          if (args.text === undefined) return { text: 'submit needs text.' }
          if (!batch.members.includes(me)) return { text: 's2s_batch: refused — this session is not a member of ' + batch.batchId + '.' }
          const existing = await board.list({ topic: batchTopic(batch.batchId), limit: 100 })
          const mine = existing.filter(function(post) { return post.author === me })
          if (mine.length > 0) {
            const same = mine.some(function(post) { return post.content === args.text })
            return { text: same
              ? 's2s_batch: already submitted (identical text) — nothing new stored.'
              : 's2s_batch: refused — you already submitted different text to this batch; a second, different result would make "collected" ambiguous. Ask the owner to open a new batch.' }
          }
          if (batch.status !== 'open') {
            const posted = await board.post({ topic: batchTopic(batch.batchId), content: args.text, author: me })
            if (isBoardRefusal(posted)) return { text: 's2s_batch: submit refused (' + posted.reason + ').' }
            return { text: 's2s_batch: the batch already closed (' + batch.status + '); your result is stored on ' + batchTopic(batch.batchId) + ' as late evidence and does NOT change the conclusion.' }
          }
          const posted = await board.post({ topic: batchTopic(batch.batchId), content: args.text, author: me })
          if (isBoardRefusal(posted)) return { text: 's2s_batch: submit refused (' + posted.reason + ').' }
          const authors = (await board.list({ topic: batchTopic(batch.batchId), limit: 100 }))
            .map(function(post) { return post.author })
            .filter(function(author): author is string { return typeof author === 'string' })
          const closed = await ledger.closeBatchIfReady(batch.batchId, authors, Date.now())
          if (closed.outcome === 'claimed') {
            return { text: 's2s_batch: stored. That was the last member — the batch is ' + closed.concluded + ' and ONE notification is queued for the owner (delivery is at-least-once; a repeat is possible, a silent drop is not).' }
          }
          if (closed.outcome === 'not-ready') {
            return { text: 's2s_batch: stored. Still waiting on ' + closed.missing.length + ' member(s). No message was sent — the owner is woken once when the batch closes.' }
          }
          return { text: 's2s_batch: stored. ' + closed.outcome + '.' }
        }
        if (args.action === 'status') {
          const authors = (await board.list({ topic: batchTopic(batch.batchId), limit: 100 }))
            .map(function(post) { return post.author })
            .filter(function(author): author is string { return typeof author === 'string' })
          // A read also concludes a timed-out batch: the owner is the one asking,
          // and the claim is atomic, so this cannot double-notify.
          const closed = batch.status === 'open'
            ? await ledger.closeBatchIfReady(batch.batchId, authors, Date.now())
            : { outcome: 'already-closed' as const, batch }
          const current = 'batch' in closed ? closed.batch : batch
          const progress = batchProgress(current, authors)
          const lines = [
            'batch:       ' + current.batchId + (current.title === undefined || current.title === null ? '' : ' "' + current.title + '"'),
            'owner:       ' + current.ownerSessionId,
            'status:      ' + current.status + (current.claimedAt == null ? '' : ' (notification claimed ' + new Date(current.claimedAt).toISOString() + ')'),
            'deadline:    ' + new Date(current.deadlineAt).toISOString(),
            'collected:   ' + progress.submitted.length + '/' + current.members.length + ' — ' + progress.submitted.join(', '),
            'missing:     ' + (progress.missing.length === 0 ? 'none' : progress.missing.join(', ')),
          ]
          if (progress.strangers.length > 0) lines.push('non-members: ' + progress.strangers.join(', ') + ' (their posts are NOT counted)')
          const readiness = batchReadiness(current, progress, Date.now())
          lines.push('next:        ' + (readiness.ready
            ? 'ready to conclude as ' + readiness.concludeAs + (current.claimedAt == null ? ' — will claim on this read' : ' — already claimed')
            : 'still collecting'))
          lines.push('note:        `collected` means stored and readable, not reviewed.')
          return { text: lines.join('\n') }
        }
        return { text: 'action must be open | submit | status.' }
      },
    }),
  ]
}

/** Cordis plugin name of the tool family. */
export const name = 's2s-tools'

export const inject = ['s2sBroker', 's2sDiscovery', 'tools']

export function apply(ctx: Context, config?: { scheduleConfigured?: boolean; lifecycleConfigured?: boolean }): void {
  const tools = ctx.get('tools') as { register(definition: ToolDefinition): () => void }
  // Passed by the parent plugin (see index.ts); absent means "assume not
  // configured", which is the safe reading — it can only under-claim a fault,
  // never invent one.
  const scheduleConfigured = config?.scheduleConfigured === true
  // Independent cold-start sampler, registered on the tool pipeline rather than
  // inside `s2s_status`: the stamp must be produced by the FIRST s2s_* call of
  // any kind, because a stamp written by the status handler is created BY the
  // act of reading the status and can never establish that `open()` came first.
  //
  // The listener goes on `ctx` — the event bus — NOT on the `tools` service.
  // `ToolRuntime` exposes only `register()`. An earlier version called
  // `tools.on(...)` behind a `typeof === 'function'` guard with a swallowing
  // `catch`, so the sampler was never attached and the failure was invisible:
  // `firstS2sToolCallAt` stayed `n/a` on the real host with no error anywhere.
  // A silent no-op is exactly what G9 forbids, so attachment is now recorded
  // and any failure is surfaced in `s2s_status` instead of being dropped.
  try {
    // `tools/pre-execute` is a WATERFALL: a listener owns the continuation and
    // must call `next()` and return its decision. Returning `void` type-errors
    // here, and would have broken every tool call had the listener ever been
    // attached — which the previous silent non-attachment conveniently hid.
    const dispose = ctx.on('tools/pre-execute', function(
      exec: { name?: string },
      next: () => Promise<unknown>,
    ) {
      const calledName = exec?.name
      if (typeof calledName === 'string' && calledName.indexOf('s2s_') === 0) {
        recordFirstS2sToolCall(calledName)
      }
      return next()
    } as never)
    ledgerDiagnostics.toolCallSamplerAttached = typeof dispose === 'function'
  } catch (error: unknown) {
    ledgerDiagnostics.toolCallSamplerError = String(error)
  }
  const broker = ctx.get('s2sBroker') as S2sBroker
  const discovery = ctx.get('s2sDiscovery') as S2sDiscoveryService
  const lifecycle = ctx.get('s2sLifecycle') as S2sLifecycleService | undefined
  const budget = ctx.get('s2sBudget') as S2sBudget | undefined
  const schedule = ctx.get('s2sSchedule') as S2sScheduleService | undefined
  // Optional like the others: the tools must still work when no ledger is
  // mounted, they just cannot report delivery state.
  const ledger = ctx.get('s2sLedger') as S2sLedger | undefined
  const disposers = buildTools({ ctx, broker, discovery, scheduleConfigured, lifecycleConfigured: config?.lifecycleConfigured === true, ...(lifecycle === undefined ? {} : { lifecycle }), ...(budget === undefined ? {} : { budget }), ...(schedule === undefined ? {} : { schedule }), ...(ledger === undefined ? {} : { ledger }) }).map(function(d) { return tools.register(d) })
  ctx.effect(function() { return function() { for (const d of disposers) d() } }, 's2s-tools.disposers')
  // T30: the lifecycle's own gates (before `registry.resume` and inside
  // `drain`, which `agent/created` can trigger without any tool call) run the
  // SAME policy the tools run — injected here so every handover point shares
  // one verdict source. The check resolves the target's AUTHORITATIVE identity
  // through discovery (origin + header provenance), then hands it to the shared
  // verdict — it never re-classifies a bare id with `origin=undefined` (that was
  // review blocker 1). A corpus miss is `unknown` (fail-closed), not eligible.
  lifecycle?.setTargetPolicyCheck(async function(sessionId) {
    const identity = await discovery.authoritativeIdentity(sessionId)
    if (identity === undefined) {
      return { code: 'S2S_TARGET_POLICY_UNAVAILABLE' as const, message: 'the session id is not in the authoritative corpus; its target policy cannot be evaluated' }
    }
    return discovery.targetPolicyVerdict(identity)
  })
}
