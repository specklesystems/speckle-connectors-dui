import { provideApolloClient, useMutation } from '@vue/apollo-composable'
import { ResourceMetaType, IssueStatus } from '~/lib/common/generated/gql/graphql'
import { issueResourceMetaSearchQuery } from '~/lib/issues/graphql/queries'
import {
  deleteResourceMetaMutation,
  updateIssueMutation
} from '~/lib/issues/graphql/mutations'
import { useAccountStore } from '~/store/accounts'
import { runApplySequence } from '~/lib/issues/apply'
import type { ApplyOutcome } from '~/lib/issues/apply'
import type { IModelCard } from '~/lib/models/card'
import type { SenderModelCard } from '~/lib/models/card/send'
import type {
  IssuesItemFragment,
  IssueResourceMetaSearchQuery
} from '~/lib/common/generated/gql/graphql'

const OBJECT_DELTAS_META_TYPE = 'objectDeltas'

/**
 * Composable that orchestrates the "Apply change requests" workflow.
 *
 * Sequence on user confirm:
 *   1. Apply the parameter changes via $parametersBinding.update (host app).
 *   2. Move the linked issue to Resolved.
 *   3. Delete the objectDelta resourceMeta record.
 */
export const useApplyChangeRequests = () => {
  const app = useNuxtApp()
  const accountStore = useAccountStore()

  /**
   * Resolve the resourceMetaId, issueId and the changes payload for a given
   * issue. Returns null if no objectDeltas record is attached to the issue
   */
  const fetchObjectDeltaRecord = async (
    issue: IssuesItemFragment,
    modelCard: IModelCard
  ): Promise<{
    resourceMetaId: string
    issueId: string
    payload: unknown
  } | null> => {
    if (!modelCard.workspaceId) {
      // Personal projects don't have a workspaceId, but resourceMetaSearch
      // requires one. There's no record to apply in that case.
      return null
    }

    const client = accountStore.getAccountClient(modelCard.accountId)

    const result = await client.query({
      query: issueResourceMetaSearchQuery,
      variables: {
        workspaceId: modelCard.workspaceId,
        projectId: modelCard.projectId,
        resourceType: ResourceMetaType.Issue,
        resourceId: issue.id,
        metaType: OBJECT_DELTAS_META_TYPE
      },
      // Fresh read: the record may have been deleted in another session,
      // and we're about to perform a destructive op.
      fetchPolicy: 'network-only'
    })

    const data = result.data as IssueResourceMetaSearchQuery | undefined
    const records = data?.resourceMetaSearch
    if (!Array.isArray(records) || records.length === 0) {
      return null
    }

    const record = records[0] as { id: string; data: unknown }
    return {
      resourceMetaId: record.id,
      issueId: issue.id,
      payload: record.data
    }
  }

  /**
   * The application ids the record's changes target, in this model card's
   * selection when the card has one (a change request can span models).
   */
  const affectedApplicationIds = (
    payload: unknown,
    modelCard: IModelCard
  ): string[] => {
    const changes = (payload as { changes?: Array<{ applicationId?: unknown }> } | null)
      ?.changes
    if (!Array.isArray(changes)) return []
    const ids = new Set<string>()
    for (const change of changes) {
      if (typeof change?.applicationId === 'string' && change.applicationId) {
        ids.add(change.applicationId)
      }
    }
    const selected =
      modelCard.typeDiscriminator === 'SenderModelCard'
        ? (modelCard as SenderModelCard).sendFilter?.selectedObjectIds ?? []
        : []
    return selected.length ? selected.filter((id) => ids.has(id)) : [...ids]
  }

  /**
   * Highlight the objects a change request touches, so the user sees what
   * "Apply changes" is about to edit. Resolves to the number highlighted.
   */
  const highlightChangeRequestObjects = async (
    issue: IssuesItemFragment,
    modelCard: IModelCard
  ): Promise<number> => {
    const record = await fetchObjectDeltaRecord(issue, modelCard)
    if (!record) return 0
    const ids = affectedApplicationIds(record.payload, modelCard)
    if (ids.length) await app.$baseBinding.highlightObjects(ids)
    return ids.length
  }

  /**
   * Run the full apply workflow. See runApplySequence for the order and what
   * each outcome leaves behind.
   */
  const applyChangeRequests = async (
    issue: IssuesItemFragment,
    modelCard: IModelCard
  ): Promise<ApplyOutcome> => {
    const record = await fetchObjectDeltaRecord(issue, modelCard)
    if (!record) return { kind: 'nothingToApply' }
    if (!app.$parametersBinding) {
      // No connector-side binding present (e.g. running headless / dev).
      // This is a hard error: we shouldn't have rendered the action.
      throw new Error('Parameters binding is not available in this host app')
    }

    const client = accountStore.getAccountClient(modelCard.accountId)
    const { mutate: deleteRecord } = provideApolloClient(client)(() =>
      useMutation(deleteResourceMetaMutation)
    )
    const { mutate: resolveIssue } = provideApolloClient(client)(() =>
      useMutation(updateIssueMutation)
    )

    return await runApplySequence({
      apply: async () => {
        const payloadString =
          typeof record.payload === 'string'
            ? record.payload
            : JSON.stringify(record.payload)
        // Connectors that predate the summary resolve with nothing: treat as applied.
        return (
          (await app.$parametersBinding.update(payloadString)) ?? {
            applied: 0,
            failed: 0,
            errors: []
          }
        )
      },
      resolveIssue: async () => {
        const res = await resolveIssue({
          input: {
            projectId: modelCard.projectId,
            issueId: record.issueId,
            status: IssueStatus.Resolved
          }
        })
        if (res?.errors?.length) throw new Error(res.errors[0].message)
      },
      deleteRecord: async () => {
        const res = await deleteRecord({
          input: {
            workspaceId: modelCard.workspaceId!,
            projectId: modelCard.projectId,
            resourceMetaId: record.resourceMetaId
          }
        })
        if (res?.errors?.length) throw new Error(res.errors[0].message)
      }
    })
  }

  return {
    applyChangeRequests,
    highlightChangeRequestObjects
  }
}
