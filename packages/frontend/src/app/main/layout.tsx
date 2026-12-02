'use client'

import { useEffect, useState } from 'react'
import { useTheme } from 'next-themes'
import dynamic from 'next/dynamic'
import { useSettingsStore } from '@/store/settings-store'
import { Button } from '@/components/ui/button'
import { Sidebar } from '@/components/sidebar'
import { UserMenu } from '@/components/user-menu'
import { SidebarToggleIcon } from '@/components/sidebar-toggle-icon'
import { useAuthStore } from '@/store/auth-store'
import { SkillApprovalInbox } from '@/components/skills/skill-approval-inbox'
import { useMainBootstrap } from '@/hooks/use-main-bootstrap'
import { AppShell } from '@/components/app-shell'
import { MOBILE_MODEL_SELECTOR_ID } from '@/components/chat/composer-layout'
import { safeStorageGet, safeStorageSet } from '@/lib/safe-storage'

// 首次安装向导只在管理员身份下加载；内部系统连接页再由向导自身分包。
const SetupWizard = dynamic(
  () => import('@/components/setup-wizard/setup-wizard').then((m) => m.SetupWizard),
  {
    ssr: false,
    loading: () => null,
  },
)

export default function MainLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const sidebarCollapsed = useSettingsStore((state) => state.sidebarCollapsed)
  const setSidebarCollapsed = useSettingsStore((state) => state.setSidebarCollapsed)
  const actorState = useAuthStore((state) => state.actorState)
  const userRole = useAuthStore((state) => state.user?.role ?? null)
  const [mounted, setMounted] = useState(false)
  const { setTheme } = useTheme()

  useMainBootstrap(true)

  // SSR 与客户端首帧都渲染骨架；挂载后再读持久化身份，避免水合不一致。
  useEffect(() => {
    setMounted(true)
  }, [])

  // 迁移旧 Zustand 主题设置到 next-themes（仅执行一次）
  useEffect(() => {
    try {
      if (safeStorageGet('local', 'theme-migrated')) return
      const raw = safeStorageGet('local', 'settings-storage')
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed?.state?.theme) {
          setTheme(parsed.state.theme)
        }
      }
    } catch {}
    safeStorageSet('local', 'theme-migrated', '1')
  }, [setTheme])

  const isActorReady = mounted && actorState !== 'loading'
  const isAdmin = actorState === 'authenticated' && userRole === 'ADMIN'

  const toolbar = (
            <div className="v2-toolbar sticky top-0 z-40 grid grid-cols-[56px_minmax(0,1fr)_56px] items-center gap-2 px-4 lg:hidden">
              <div>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={sidebarCollapsed ? '展开侧边栏' : '打开侧边栏'}
                  className="group/sidebar-toggle h-11 w-11 rounded-[8px] text-ink-tertiary hover:bg-surface-hover hover:text-foreground"
                  onClick={() => {
                    try {
                      if (sidebarCollapsed) {
                        setSidebarCollapsed(false)
                      }
                      window.dispatchEvent(new Event('aichat:sidebar-open'))
                    } catch {}
                  }}
                >
                  <SidebarToggleIcon className="h-5 w-5" />
                </Button>
              </div>
              <div id={MOBILE_MODEL_SELECTOR_ID} className="flex min-w-0 items-center justify-center" />
              <div className="justify-self-end">
                <UserMenu variant="icon" />
              </div>
            </div>
  )

  return (
    <AppShell
      ready={isActorReady}
      sidebar={<Sidebar />}
      toolbar={toolbar}
    >
      {isAdmin ? <SetupWizard /> : null}
      {isActorReady ? <SkillApprovalInbox /> : null}
      {children}
    </AppShell>
  )
}
