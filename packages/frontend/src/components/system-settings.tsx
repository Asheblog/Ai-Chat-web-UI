"use client"

import { useEffect, useRef, useState } from "react"
import { DEFAULT_SYSTEM_LEAF, renderSystemLeaf } from "./settings/system-settings-registry"
import { resolveExtensionLeaf } from "./settings/extensions-navigation"
import { isDialogOpen } from "./settings/settings-flash-bus"
import { safeStorageGet, safeStorageSet } from "@/lib/safe-storage"

// 路由页宿主的叶子渲染 hostId（与 Dialog 的 "dialog" 区分，用于卡定位请求匹配）
const LAYOUT_HOST_ID = "layout"

const MODULE_STORAGE_KEY = "settings:system:v2-module"

type SystemSettingsProps = {
  activeKey?: string
}

export function SystemSettings({ activeKey }: SystemSettingsProps) {
  // Controlled mode: render specified leaf, no side effects
  if (activeKey !== undefined) {
    const content = renderSystemLeaf(activeKey, LAYOUT_HOST_ID)
    if (!content) {
      return (
        <div className="v2-panel-soft p-6 text-sm text-muted-foreground">
          暂无可用的系统设置模块
        </div>
      )
    }
    return <div className="min-w-0">{content}</div>
  }

  // Uncontrolled mode: manage internal state, listen for events, persist to localStorage
  return <SystemSettingsUncontrolled />
}

function SystemSettingsUncontrolled() {
  const [activeKey, setActiveKey] = useState(DEFAULT_SYSTEM_LEAF)
  const initialKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (typeof window === "undefined") return
    const saved = safeStorageGet("local", MODULE_STORAGE_KEY)
    if (saved && !initialKeyRef.current && renderSystemLeaf(saved, LAYOUT_HOST_ID) !== null) {
      initialKeyRef.current = saved
      setActiveKey(saved)
    }

    const handler = (event: Event) => {
      if (isDialogOpen()) return
      const detail = (event as CustomEvent<{ key?: string; cardKey?: string; hostId?: string }>).detail
      if (detail?.hostId && detail.hostId !== LAYOUT_HOST_ID) return
      const key = detail?.key ? resolveExtensionLeaf(detail.key, detail.cardKey) : undefined
      if (key && renderSystemLeaf(key, LAYOUT_HOST_ID) !== null) {
        setActiveKey(key)
        safeStorageSet("local", MODULE_STORAGE_KEY, key)
      }
    }

    window.addEventListener("aichat:system-settings-select", handler as EventListener)
    return () => {
      window.removeEventListener("aichat:system-settings-select", handler as EventListener)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("aichat:system-settings-active", { detail: { key: activeKey } }))
    }
  }, [activeKey])

  const content = renderSystemLeaf(activeKey, LAYOUT_HOST_ID)

  if (!content) {
    return (
      <div className="v2-panel-soft p-6 text-sm text-muted-foreground">
        暂无可用的系统设置模块
      </div>
    )
  }

  return <div className="min-w-0">{content}</div>
}

export default SystemSettings
