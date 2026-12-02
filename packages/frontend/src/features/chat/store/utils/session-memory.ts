import {
  READING_ANCHOR_STORAGE_KEY,
  parseReadingAnchorStore,
  serializeReadingAnchorStore,
} from '@/features/chat/reading-nav'
import { safeStorageGet, safeStorageRemove, safeStorageSet } from '@/lib/safe-storage'
import type { ChatState, MessageMeta, MessageRenderCacheEntry } from '@/types'
import type { MessageId } from '../types'

export const MAX_HYDRATED_SESSIONS = 8
export const MAX_IMAGE_CACHE_ENTRIES = 40
export const MAX_RENDER_CACHE_ENTRIES = 200

const CUSTOM_REQUEST_PREFIX = 'aichat:custom-request:'
const KB_SELECTED_PREFIX = 'kb-selected-'

const toKey = (id: MessageId): string => (typeof id === 'string' ? id : String(id))

export const upsertBoundedImageCache = (
  cache: Record<string, string[]>,
  entries: Array<[string, string[]]>,
  maxEntries: number = MAX_IMAGE_CACHE_ENTRIES,
): Record<string, string[]> => {
  const existingKeys = Object.keys(cache)
  if (entries.length === 0 && existingKeys.length <= maxEntries) {
    return cache
  }
  const next: Record<string, string[]> = { ...cache }
  for (const [clientId, images] of entries) {
    if (!clientId || !Array.isArray(images) || images.length === 0) continue
    if (Object.prototype.hasOwnProperty.call(next, clientId)) {
      delete next[clientId]
    }
    next[clientId] = images
  }
  const keys = Object.keys(next)
  if (keys.length > maxEntries) {
    const excess = keys.length - maxEntries
    for (let i = 0; i < excess; i += 1) {
      delete next[keys[i]]
    }
  }
  return next
}

export const enforceRenderCacheLimit = (
  renderCache: Record<string, MessageRenderCacheEntry>,
  maxEntries: number = MAX_RENDER_CACHE_ENTRIES,
): Record<string, MessageRenderCacheEntry> => {
  const keys = Object.keys(renderCache)
  if (keys.length <= maxEntries) return renderCache
  const sorted = keys.sort(
    (a, b) => (renderCache[a]?.updatedAt ?? 0) - (renderCache[b]?.updatedAt ?? 0),
  )
  const next: Record<string, MessageRenderCacheEntry> = { ...renderCache }
  const excess = sorted.length - maxEntries
  for (let i = 0; i < excess; i += 1) {
    delete next[sorted[i]]
  }
  return next
}

export const pruneSessionsFromChatState = (
  state: Pick<
    ChatState,
    | 'messageMetas'
    | 'messageBodies'
    | 'messageRenderCache'
    | 'messageMetrics'
    | 'messagesHydrated'
    | 'messagePaginationBySession'
    | 'toolEvents'
    | 'assistantVariantSelections'
    | 'messageImageCache'
    | 'sessionUsageTotalsMap'
  >,
  sessionIdsToRemove: number[],
  options: { removeImages?: boolean; removeUsageTotals?: boolean } = {},
): Partial<ChatState> => {
  if (sessionIdsToRemove.length === 0) return {}
  const removeSet = new Set(sessionIdsToRemove)

  const removedKeys = new Set<string>()
  const removedClientIds = new Set<string>()
  const nextMetas: MessageMeta[] = []
  const remainingClientIds = new Set<string>()
  const remainingParentKeys = new Set<string>()

  for (const meta of state.messageMetas) {
    if (removeSet.has(meta.sessionId)) {
      removedKeys.add(toKey(meta.id))
      if (meta.clientMessageId) {
        removedClientIds.add(meta.clientMessageId)
      }
      continue
    }
    nextMetas.push(meta)
    if (meta.clientMessageId) {
      remainingClientIds.add(meta.clientMessageId)
    }
    if (meta.role === 'assistant' && meta.parentMessageId != null) {
      remainingParentKeys.add(toKey(meta.parentMessageId))
    }
  }

  const nextBodies = { ...state.messageBodies }
  const nextRenderCache = { ...state.messageRenderCache }
  const nextMetrics = { ...(state.messageMetrics || {}) }
  for (const key of removedKeys) {
    delete nextBodies[key]
    delete nextRenderCache[key]
    delete nextMetrics[key]
  }

  const nextHydrated = { ...state.messagesHydrated }
  const nextPaging = { ...state.messagePaginationBySession }
  for (const sid of removeSet) {
    delete nextHydrated[sid]
    delete nextPaging[sid]
  }

  const nextVariantSelections: Record<string, MessageId> = {}
  for (const [parentKey, variantId] of Object.entries(state.assistantVariantSelections || {})) {
    if (remainingParentKeys.has(parentKey)) {
      nextVariantSelections[parentKey] = variantId
    }
  }

  const nextToolEvents = state.toolEvents.filter((event) => !removeSet.has(event.sessionId))

  const result: Partial<ChatState> = {
    messageMetas: nextMetas,
    messageBodies: nextBodies,
    messageRenderCache: nextRenderCache,
    messageMetrics: nextMetrics,
    messagesHydrated: nextHydrated,
    messagePaginationBySession: nextPaging,
    assistantVariantSelections: nextVariantSelections,
    toolEvents: nextToolEvents,
  }

  if (options.removeImages) {
    const nextImageCache = { ...state.messageImageCache }
    let imagesMutated = false
    for (const cid of removedClientIds) {
      if (!remainingClientIds.has(cid) && Object.prototype.hasOwnProperty.call(nextImageCache, cid)) {
        delete nextImageCache[cid]
        imagesMutated = true
      }
    }
    if (imagesMutated) {
      result.messageImageCache = nextImageCache
    }
  }

  if (options.removeUsageTotals) {
    const nextUsageTotals = { ...state.sessionUsageTotalsMap }
    let usageMutated = false
    for (const sid of removeSet) {
      if (Object.prototype.hasOwnProperty.call(nextUsageTotals, sid)) {
        delete nextUsageTotals[sid]
        usageMutated = true
      }
    }
    if (usageMutated) {
      result.sessionUsageTotalsMap = nextUsageTotals
    }
  }

  return result
}

export const clearSessionBrowserStorage = (sessionId: number): void => {
  if (typeof window === 'undefined' || !Number.isFinite(sessionId)) return
  safeStorageRemove('local', `${CUSTOM_REQUEST_PREFIX}${sessionId}`)
  safeStorageRemove('session', `${KB_SELECTED_PREFIX}${sessionId}`)
  const rawAnchor = safeStorageGet('session', READING_ANCHOR_STORAGE_KEY)
  if (rawAnchor) {
    const store = parseReadingAnchorStore(rawAnchor)
    if (Object.prototype.hasOwnProperty.call(store, sessionId)) {
      delete store[sessionId]
      if (Object.keys(store).length > 0) {
        safeStorageSet('session', READING_ANCHOR_STORAGE_KEY, serializeReadingAnchorStore(store))
      } else {
        safeStorageRemove('session', READING_ANCHOR_STORAGE_KEY)
      }
    }
  }
}
