import { describe, expect, it } from 'vitest'
import { runApplySequence } from '~/lib/issues/apply'

const clean = { applied: 3, failed: 0, errors: [] }

const sequence = (overrides: Partial<Parameters<typeof runApplySequence>[0]> = {}) => {
  const calls: string[] = []
  const steps = {
    apply: () => {
      calls.push('apply')
      return Promise.resolve(clean)
    },
    resolveIssue: () => {
      calls.push('resolve')
      return Promise.resolve()
    },
    deleteRecord: () => {
      calls.push('delete')
      return Promise.resolve()
    },
    ...overrides
  }
  return { calls, run: () => runApplySequence(steps) }
}

describe('runApplySequence', () => {
  it('applies, resolves the issue, then deletes the record', async () => {
    const { calls, run } = sequence()
    expect(await run()).toEqual({ kind: 'applied', summary: clean })
    expect(calls).toEqual(['apply', 'resolve', 'delete'])
  })

  it('keeps the record and leaves the issue open when some writes fail', async () => {
    const partial = { applied: 2, failed: 1, errors: ['Wall 1: read-only'] }
    const { calls, run } = sequence({ apply: () => Promise.resolve(partial) })
    expect(await run()).toEqual({ kind: 'partlyApplied', summary: partial })
    expect(calls).toEqual([])
  })

  it("keeps the record with the server's reason when the issue can't be resolved", async () => {
    const { calls, run } = sequence({
      resolveIssue: () =>
        Promise.reject(
          new Error('Your token does not have the required scope for this action')
        )
    })
    expect(await run()).toEqual({
      kind: 'issueNotResolved',
      summary: clean,
      reason: 'Your token does not have the required scope for this action'
    })
    expect(calls).toEqual(['apply'])
  })

  it('keeps the record without retry advice when only an owner can resolve', async () => {
    const { calls, run } = sequence({
      resolveIssue: () =>
        Promise.reject(
          new Error(
            'You do not have enough permissions in the project to perform this action'
          )
        )
    })
    expect(await run()).toEqual({ kind: 'resolveNotAllowed', summary: clean })
    expect(calls).toEqual(['apply'])
  })

  it('keeps the reason when the permission refusal is not the project role', async () => {
    const { calls, run } = sequence({
      resolveIssue: () =>
        Promise.reject(
          new Error(
            'You do not have enough permissions in the workspace to perform this action'
          )
        )
    })
    expect(await run()).toEqual({
      kind: 'issueNotResolved',
      summary: clean,
      reason:
        'You do not have enough permissions in the workspace to perform this action'
    })
    expect(calls).toEqual(['apply'])
  })

  it('still counts as applied when only deleting the record fails', async () => {
    const { calls, run } = sequence({
      deleteRecord: () => Promise.reject(new Error('Record is locked.'))
    })
    expect(await run()).toEqual({
      kind: 'recordNotDeleted',
      summary: clean,
      reason: 'Record is locked'
    })
    expect(calls).toEqual(['apply', 'resolve'])
  })

  it('lets a failing host apply surface as an error', async () => {
    const { calls, run } = sequence({
      apply: () => Promise.reject(new Error('Revit is busy'))
    })
    await expect(run()).rejects.toThrow('Revit is busy')
    expect(calls).toEqual([])
  })
})
