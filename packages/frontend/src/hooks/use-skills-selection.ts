'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createInFlightDeduper, createTtlCache } from '@aichat/shared/cache-utils'
import { listSessionSkillOptions, updateSessionSkillBinding, listSkillCatalog } from '@/features/skills/api'
import { registerAccountResetHandler } from '@/store/account-reset'
import { useAuthStore } from '@/store/auth-store'
import type { SkillCatalogItem, SkillRuntimeReference } from '@/types'

export interface SkillOption {
  skillId: number
  versionId: number | null
  slug: string
  label: string
  description?: string
  enabled: boolean
  updating?: boolean
  sourceLabel?: string
  licenseName?: string | null
}

interface ExtraSkillCatalogEntry {
  id: number
  versionId: number | null
  slug: string
  displayName: string
  description?: string | null
  enabled: boolean
  sourceLabel?: string
  licenseName?: string | null
}

const SKILLS_CACHE_TTL_MS = 30_000
const draftCatalogCache = createTtlCache<string, ExtraSkillCatalogEntry[]>({
  ttlMs: SKILLS_CACHE_TTL_MS,
  maxEntries: 8,
})
const sessionOptionsCache = createTtlCache<string, ExtraSkillCatalogEntry[]>({
  ttlMs: SKILLS_CACHE_TTL_MS,
  maxEntries: 32,
})
const skillsDeduper = createInFlightDeduper<string, ExtraSkillCatalogEntry[]>()
const skillsResetListeners = new Set<() => void>()

export const resetSkillsSelectionCache = (): void => {
  draftCatalogCache.clear()
  sessionOptionsCache.clear()
  skillsDeduper.clear()
  for (const listener of skillsResetListeners) {
    listener()
  }
}

registerAccountResetHandler(resetSkillsSelectionCache)

const cloneEntries = (items: ExtraSkillCatalogEntry[]): ExtraSkillCatalogEntry[] =>
  items.map((item) => ({ ...item }))

function mapCatalogItems(items: SkillCatalogItem[]): ExtraSkillCatalogEntry[] {
  return items
    .map((item) => ({
      id: Number(item.id),
      versionId: item.defaultVersion?.id ?? null,
      slug: String(item.slug || '').trim(),
      displayName: String(item.displayName || item.slug || '').trim(),
      description: item.description || null,
      enabled: false,
      sourceLabel: item.sourceKey || item.sourceType || undefined,
      licenseName: item.licenseName ?? null,
    }))
    .filter((item) => item.id > 0 && item.slug.length > 0)
}

function mapSessionOptionItems(items: SkillCatalogItem[]): ExtraSkillCatalogEntry[] {
  return items
    .map((item) => ({
      id: Number(item.id),
      versionId: item.defaultVersion?.id ?? null,
      slug: String(item.slug || '').trim(),
      displayName: String(item.displayName || item.slug || '').trim(),
      description: item.description || null,
      enabled: Boolean(item.sessionBinding?.enabled && item.sessionBinding.versionId === item.defaultVersion?.id),
      sourceLabel: item.sourceKey || item.sourceType || undefined,
      licenseName: item.licenseName ?? null,
    }))
    .filter((item) => item.id > 0 && item.slug.length > 0)
}

export const useSkillsSelection = (sessionId?: number | null) => {
  const [extraSkillsCatalog, setExtraSkillsCatalog] = useState<ExtraSkillCatalogEntry[]>([])
  const [updatingSkillIds, setUpdatingSkillIds] = useState<number[]>([])
  const [loadRequested, setLoadRequested] = useState(false)
  const actorState = useAuthStore((state) => state.actorState)
  const actorUserId = useAuthStore((state) => state?.user?.id ?? null)
  const isAuthenticated = actorState === 'authenticated'
  const hasSession = Boolean(sessionId)
  const canUsePrivateSkills = isAuthenticated && hasSession

  const catalogRef = useRef(extraSkillsCatalog)
  catalogRef.current = extraSkillsCatalog
  const loadedKeyRef = useRef<string | null>(null)

  const actorScope = actorUserId != null ? `user:${actorUserId}` : 'auth'
  const loadKey = !isAuthenticated
    ? 'anon'
    : hasSession
      ? `${actorScope}:session:${sessionId}`
      : `${actorScope}:draft`
  const loadKeyRef = useRef(loadKey)
  loadKeyRef.current = loadKey

  useEffect(() => {
    const onAccountReset = () => {
      loadedKeyRef.current = null
      catalogRef.current = []
      setExtraSkillsCatalog([])
      setLoadRequested(false)
    }
    skillsResetListeners.add(onAccountReset)
    return () => {
      skillsResetListeners.delete(onAccountReset)
    }
  }, [])

  useEffect(() => {
    setLoadRequested(false)
    if (!isAuthenticated) {
      loadedKeyRef.current = null
      setExtraSkillsCatalog([])
      return
    }
    const cached = hasSession && sessionId
      ? sessionOptionsCache.get(loadKey)
      : draftCatalogCache.get(loadKey)
    if (cached) {
      const cloned = cloneEntries(cached)
      catalogRef.current = cloned
      setExtraSkillsCatalog(cloned)
      loadedKeyRef.current = loadKey
    } else {
      loadedKeyRef.current = null
      setExtraSkillsCatalog([])
    }
  }, [hasSession, isAuthenticated, loadKey, sessionId])

  const toEnabledRefs = useCallback((items: ExtraSkillCatalogEntry[]): SkillRuntimeReference[] => {
    return items
      .filter((item): item is ExtraSkillCatalogEntry & { versionId: number } =>
        item.enabled && item.versionId != null,
      )
      .map((item) => ({ skillId: item.id, versionId: item.versionId }))
  }, [])

  const load = useCallback(async (): Promise<ExtraSkillCatalogEntry[]> => {
    if (!isAuthenticated) {
      setExtraSkillsCatalog([])
      return []
    }
    const targetCache = hasSession && sessionId ? sessionOptionsCache : draftCatalogCache
    const cached = targetCache.get(loadKey)
    if (cached) {
      if (loadedKeyRef.current === loadKey) {
        return catalogRef.current
      }
      const cloned = cloneEntries(cached)
      catalogRef.current = cloned
      setExtraSkillsCatalog(cloned)
      loadedKeyRef.current = loadKey
      return cloned
    }

    try {
      const fetched = await skillsDeduper.run(loadKey, async () => {
        let entries: ExtraSkillCatalogEntry[] = []
        if (hasSession && sessionId) {
          const response = await listSessionSkillOptions(sessionId)
          const list = Array.isArray(response?.data?.items) ? response.data.items : []
          entries = mapSessionOptionItems(list)
        } else {
          const response = await listSkillCatalog()
          const list: SkillCatalogItem[] = Array.isArray(response?.data) ? response.data : []
          const userPrivateActive = list.filter(
            (item) =>
              item.visibility === 'user_private' &&
              item.status === 'active' &&
              item.defaultVersion != null,
          )
          entries = mapCatalogItems(userPrivateActive)
        }
        targetCache.set(loadKey, entries)
        return entries
      })
      const cloned = cloneEntries(fetched)
      if (loadKeyRef.current === loadKey) {
        catalogRef.current = cloned
        setExtraSkillsCatalog(cloned)
        loadedKeyRef.current = loadKey
      }
      return cloned
    } catch {
      if (loadKeyRef.current === loadKey) {
        loadedKeyRef.current = null
        catalogRef.current = []
        setExtraSkillsCatalog([])
      }
      return []
    }
  }, [hasSession, isAuthenticated, loadKey, sessionId])

  useEffect(() => {
    if (!loadRequested) return
    void load()
  }, [load, loadRequested])

  const ensureLoaded = useCallback(async () => {
    setLoadRequested(true)
    await load()
  }, [load])

  const skillOptions = useMemo<SkillOption[]>(() => {
    return extraSkillsCatalog.map((item) => ({
      skillId: item.id,
      versionId: item.versionId,
      slug: item.slug,
      label: item.displayName || item.slug,
      description: item.description || undefined,
      enabled: item.enabled,
      updating: updatingSkillIds.includes(item.id),
      sourceLabel: item.sourceLabel,
      licenseName: item.licenseName,
    }))
  }, [extraSkillsCatalog, updatingSkillIds])

  const enabledExtraSkills = useMemo<SkillRuntimeReference[]>(
    () => toEnabledRefs(extraSkillsCatalog),
    [extraSkillsCatalog, toEnabledRefs],
  )

  const ensureExtraSkills = useCallback(async () => {
    setLoadRequested(true)
    const catalog = await load()
    return toEnabledRefs(catalog)
  }, [load, toEnabledRefs])

  const toggleSkillOption = useCallback(async (skillId: number, enabled: boolean) => {
    if (!hasSession) {
      const next = catalogRef.current.map((item) =>
        item.id === skillId ? { ...item, enabled } : item,
      )
      catalogRef.current = next
      setExtraSkillsCatalog(next)
      // 草稿选择只存在于内存；同步写回缓存，避免 30s 内切走再回来被旧基线覆盖。
      if (isAuthenticated && loadedKeyRef.current === loadKey) {
        draftCatalogCache.set(loadKey, cloneEntries(next))
      }
      return
    }

    if (!sessionId || actorState !== 'authenticated') return
    const skill = catalogRef.current.find((item) => item.id === skillId)
    if (!skill?.versionId) return
    setUpdatingSkillIds((prev) => (prev.includes(skillId) ? prev : [...prev, skillId]))
    const previous = catalogRef.current
    const updated = previous.map((item) => (item.id === skillId ? { ...item, enabled } : item))
    catalogRef.current = updated
    setExtraSkillsCatalog(updated)
    try {
      const response = await updateSessionSkillBinding(sessionId, {
        skillId,
        versionId: skill.versionId,
        enabled,
      })
      if (!response?.success) {
        throw new Error(response?.error || '更新 Skill 失败')
      }
      sessionOptionsCache.set(loadKey, cloneEntries(updated))
    } catch {
      // 账号/会话已切换时不要用旧列表回填当前视图（重置处理器已清空）。
      if (loadKeyRef.current === loadKey) {
        catalogRef.current = previous
        setExtraSkillsCatalog(previous)
      }
    } finally {
      setUpdatingSkillIds((prev) => prev.filter((id) => id !== skillId))
    }
  }, [actorState, hasSession, isAuthenticated, loadKey, sessionId])

  return {
    enabledExtraSkills,
    canUsePrivateSkills,
    skillOptions,
    toggleSkillOption,
    ensureLoaded,
    ensureExtraSkills,
  }
}
