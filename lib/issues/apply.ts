import type { ParameterUpdateSummary } from '~/lib/bindings/definitions/IParametersBinding'

export type ApplyOutcome =
  | { kind: 'nothingToApply' }
  | { kind: 'partlyApplied'; summary: ParameterUpdateSummary }
  | { kind: 'applied'; summary: ParameterUpdateSummary }
  | { kind: 'issueNotResolved'; summary: ParameterUpdateSummary; reason: string }
  | { kind: 'resolveNotAllowed'; summary: ParameterUpdateSummary }
  | { kind: 'recordNotDeleted'; summary: ParameterUpdateSummary; reason: string }

// Without a trailing full stop, so the reason reads inside a sentence.
const reasonOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/\.$/, '')

// ENG-12062: only project owners may change an issue's status, so a contributor's resolve fails on
// the role check. Matched on the message because a missing token scope is FORBIDDEN too, and that
// one clears once the server grants the scope, so applying again is still the right advice there.
const isRoleRefusal = (error: unknown) =>
  /not have enough permissions in the project/i.test(
    error instanceof Error ? error.message : String(error)
  )

/**
 * Applies a change request, then resolves its issue, then deletes its record.
 * ENG-12062: the record goes last, so a resolve that fails leaves it in place
 * and applying again re-runs the (idempotent) host writes and the resolve.
 */
export const runApplySequence = async (steps: {
  apply: () => Promise<ParameterUpdateSummary>
  resolveIssue: () => Promise<void>
  deleteRecord: () => Promise<void>
}): Promise<ApplyOutcome> => {
  const summary = await steps.apply()
  if (summary.failed > 0) return { kind: 'partlyApplied', summary }

  try {
    await steps.resolveIssue()
  } catch (error) {
    if (isRoleRefusal(error)) return { kind: 'resolveNotAllowed', summary }
    return { kind: 'issueNotResolved', summary, reason: reasonOf(error) }
  }

  try {
    await steps.deleteRecord()
  } catch (error) {
    return { kind: 'recordNotDeleted', summary, reason: reasonOf(error) }
  }

  return { kind: 'applied', summary }
}
