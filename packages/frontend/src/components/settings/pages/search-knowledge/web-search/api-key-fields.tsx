"use client"

import { Check, KeyRound, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SettingRow } from "@/components/settings/components/setting-row"
import type { WebSearchEngine } from "@/types"
import { cn } from "@/lib/utils"
import { ENGINE_LABELS, ENGINE_OPTIONS } from "./web-search-constants"

export interface ApiKeyFieldsProps {
  drafts: Record<WebSearchEngine, string>
  clears: Record<WebSearchEngine, boolean>
  /** 该引擎当前是否已配置 Key（已考虑「待清除」） */
  hasKey: (engine: WebSearchEngine) => boolean
  /** 服务端已有保存的 Key（不含本次草稿）；只有它允许进入清除确认 */
  canClear: (engine: WebSearchEngine) => boolean
  onDraftChange: (engine: WebSearchEngine, value: string) => void
  onClear: (engine: WebSearchEngine) => void
  onCancelClear: (engine: WebSearchEngine) => void
}

/**
 * 五个搜索引擎的 Key 输入：留空表示不修改，显式清除会在保存时提交空串。
 * 凭据只写不读，因此这里只回显「已配置 / 未配置」。
 */
export function ApiKeyFields({
  drafts,
  clears,
  hasKey,
  canClear,
  onDraftChange,
  onClear,
  onCancelClear,
}: ApiKeyFieldsProps) {
  return (
    <div className="space-y-1">
      {ENGINE_OPTIONS.map((engine) => {
        const label = `${ENGINE_LABELS[engine.value]} API Key`
        const inputId = `web-search-key-${engine.value}`
        const configured = hasKey(engine.value)
        const isClearing = clears[engine.value]
        const clearDisabled = !canClear(engine.value) || isClearing
        return (
          <SettingRow
            key={engine.value}
            htmlFor={inputId}
            title={
              <span className="flex flex-wrap items-center gap-2">
                <KeyRound className="h-3.5 w-3.5 shrink-0 text-ink-tertiary" aria-hidden="true" />
                <span>{label}</span>
                <Badge variant={isClearing ? "destructive" : configured ? "secondary" : "outline"}>
                  {isClearing ? "待清除" : configured ? "已配置" : "未配置"}
                </Badge>
              </span>
            }
            description={
              engine.value === "deepseek"
                ? "凭据只写不读；清除只删除设置中保存的密钥，部署环境变量或服务器密钥仍可生效。"
                : "凭据只写不读；输入新值保存替换，留空不修改。清除只删除设置中保存的密钥，部署环境变量仍可能生效。"
            }
            controlWidthClassName="sm:max-w-xl"
          >
            {(descriptionId) => (
              <div className="w-full space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    id={inputId}
                    type="password"
                    autoComplete="off"
                    aria-label={label}
                    aria-describedby={descriptionId}
                    value={drafts[engine.value]}
                    placeholder={isClearing ? "输入新 Key 可改为替换" : "输入新 Key 替换（留空不修改）"}
                    onChange={(event) => onDraftChange(engine.value, event.target.value)}
                    className="min-w-0 flex-1"
                  />
                  {isClearing ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`取消清除 ${ENGINE_LABELS[engine.value]} Key`}
                      onClick={() => onCancelClear(engine.value)}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                      保留已保存密钥
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`清除 ${ENGINE_LABELS[engine.value]} Key`}
                      onClick={() => onClear(engine.value)}
                      disabled={clearDisabled}
                    >
                      清除
                    </Button>
                  )}
                </div>
                {isClearing ? (
                  <p role="status" className="flex items-start gap-1.5 text-xs leading-5 text-destructive">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    保存后将删除设置中保存的 {ENGINE_LABELS[engine.value]} Key；部署环境变量仍可能生效。
                  </p>
                ) : null}
              </div>
            )}
          </SettingRow>
        )
      })}
    </div>
  )
}
