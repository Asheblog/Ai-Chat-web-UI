'use client'

import { useEffect, useRef } from 'react'
import { useAuthStore } from '@/store/auth-store'
import { useChatStore } from '@/store/chat-store'
import { useModelsStore } from '@/store/models-store'
import { useSettingsStore } from '@/store/settings-store'
import { safeStorageRemove } from '@/lib/safe-storage'

/**
 * /main 壳层唯一预热入口：system settings / sessions / models。
 * 组件层不应再各自发起平行的空则 fetch。
 */
export function useMainBootstrap(enabled: boolean) {
  const actorState = useAuthStore((state) => state.actorState)
  const userId = useAuthStore((state) => state.user?.id ?? null)
  const fetchSystemSettings = useSettingsStore((state) => state.fetchSystemSettings)
  const fetchPublicBranding = useSettingsStore((state) => state.fetchPublicBranding)
  const fetchSessions = useChatStore((state) => state.fetchSessions)
  const fetchModels = useModelsStore((state) => state.fetchAll)
  const bootstrappedForActor = useRef<string | null>(null)

  useEffect(() => {
    // 旧版登录页曾把明文密码写入 auth_saved，登录页只在访问时清理；
    // 长期保持登录的用户不会回到登录页，这里在主壳预热时补一次清扫。
    safeStorageRemove('local', 'auth_saved')
    if (!enabled) return
    if (actorState === 'loading') return

    const key = actorState === 'authenticated' ? `authenticated:${userId ?? ''}` : actorState
    if (bootstrappedForActor.current === key) return
    bootstrappedForActor.current = key

    const resetIfStillCurrent = () => {
      if (bootstrappedForActor.current === key) {
        bootstrappedForActor.current = null
      }
    }

    const runSessionsTask = async () => {
      try {
        await fetchSessions()
        if (useChatStore.getState().error) {
          resetIfStillCurrent()
        }
      } catch {
        resetIfStillCurrent()
      }
    }

    const runModelsTask = async () => {
      try {
        await fetchModels()
        if (useModelsStore.getState().error) {
          resetIfStillCurrent()
        }
      } catch {
        resetIfStillCurrent()
      }
    }

    const runSettingsTask = async () => {
      if (actorState === 'authenticated') {
        try {
          await fetchSystemSettings()
          if (useSettingsStore.getState().error) {
            resetIfStillCurrent()
          }
        } catch {
          resetIfStillCurrent()
        }
      } else {
        try {
          const ok = await fetchPublicBranding()
          if (ok === false) {
            resetIfStillCurrent()
          }
        } catch {
          resetIfStillCurrent()
        }
      }
    }

    void Promise.all([runSessionsTask(), runModelsTask(), runSettingsTask()])
  }, [
    actorState,
    userId,
    enabled,
    fetchModels,
    fetchPublicBranding,
    fetchSessions,
    fetchSystemSettings,
  ])
}
