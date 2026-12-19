/**
 * Domain errors for the s2s seam. Failures carry a stable machine-routable
 * code; route on `code`, never by parsing `message`.
 * @module dsh-s2s/error
 */
import { HarnessError } from '@deepseek-ai/dsh-llm'

export type S2sErrorCode =
  | 'S2S_UNKNOWN_SESSION'
  | 'S2S_AMBIGUOUS_NAME'
  | 'S2S_DORMANT'
  | 'S2S_LIFECYCLE'
  | 'S2S_BUDGET_EXCEEDED'
  | 'S2S_BUDGET_RATE'
  | 'S2S_BUDGET_MEANINGLESS'
  | 'S2S_INVALID_MESSAGE'
  | 'S2S_LEDGER'
  | 'S2S_SCHEDULE'
  | 'S2S_SELF_TARGET'
  | 'S2S_ARCHIVED_TARGET'
  | 'S2S_SUBAGENT_TARGET'
  | 'S2S_TARGET_POLICY_UNAVAILABLE'
  /**
   * The message already left the mailbox: it was handed into the target's
   * inbox, so this plugin cannot take it back. A distinct code exists so a
   * caller can tell "cannot withdraw, too late" from "no such message" —
   * reporting both as the same thing would be an overclaim in one direction
   * and a false absence in the other.
   */
| 'S2S_NOT_RETRACTABLE'
| 'S2S_INCOMPATIBLE_AGENT'

export class S2sError extends HarnessError {
  override readonly code: S2sErrorCode
  constructor(message: string, code: S2sErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}
