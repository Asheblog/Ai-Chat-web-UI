"use client"

import { KeyRound, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SettingRow } from "@/components/settings/components/setting-row"
import { Switch } from "@/components/ui/switch"

export type UrlReaderCredentialKind = "youtube" | "supadata" | "jina"

export interface UrlReaderEnhancementsDrafts {
  youtubeApiKey: string
  supadataApiKey: string
  jinaApiKey: string
}

export interface UrlReaderEnhancementsClears {
  youtube: boolean
  supadata: boolean
  jina: boolean
}

export interface UrlReaderEnhancementsProps {
  drafts: UrlReaderEnhancementsDrafts
  clears: UrlReaderEnhancementsClears
  hasKey: Record<UrlReaderCredentialKind, boolean>
  canClear: Record<UrlReaderCredentialKind, boolean>
  supadataAllowAuto: boolean
  jinaFallbackEnable: boolean
  onDraftChange: (kind: UrlReaderCredentialKind, value: string) => void
  onClear: (kind: UrlReaderCredentialKind) => void
  onCancelClear: (kind: UrlReaderCredentialKind) => void
  onSupadataAllowAutoChange: (value: boolean) => void
  onJinaFallbackEnableChange: (value: boolean) => void
}

const CREDENTIAL_FIELDS: Array<{
  kind: UrlReaderCredentialKind
  draftKey: keyof UrlReaderEnhancementsDrafts
  label: string
  inputId: string
  hint: string
}> = [
  {
    kind: "youtube",
    draftKey: "youtubeApiKey",
    label: "YouTube Data API v3 Key",
    inputId: "url-reader-key-youtube",
    hint: "用于频道历史列表（突破 RSS 15 条上限）与视频元数据/章节抓取；每天免费 10,000 units。",
  },
  {
    kind: "supadata",
    draftKey: "supadataApiKey",
    label: "Supadata 字幕 API Key",
    inputId: "url-reader-key-supadata",
    hint: "用于获取 YouTube 字幕；默认使用原生字幕，不启用无字幕时的 AI 语音转写。",
  },
  {
    kind: "jina",
    draftKey: "jinaApiKey",
    label: "Jina Reader API Key（可选）",
    inputId: "url-reader-key-jina",
    hint: "可选凭据；启用云端回退后，Jina Reader 会把目标网页地址发送给第三方。",
  },
]

export function UrlReaderEnhancements({
  drafts,
  clears,
  hasKey,
  canClear,
  supadataAllowAuto,
  jinaFallbackEnable,
  onDraftChange,
  onClear,
  onCancelClear,
  onSupadataAllowAutoChange,
  onJinaFallbackEnableChange,
}: UrlReaderEnhancementsProps) {
  return (
    <div className="space-y-4 rounded-md border border-border p-3">
      <div>
        <p className="text-sm font-semibold leading-6 text-foreground">
          网页读取：YouTube 专用通道与 Jina Reader 云端回退
        </p>
        <p className="mt-1 text-[13px] leading-relaxed text-ink-tertiary">
          面向低内存云服务器设计：YouTube 走官方 API + 托管字幕服务，通用网页读取失败时可回退至 Jina Reader，不占用本地浏览器内存；凭据只写不读，输入新值保存替换，留空保存不修改。
        </p>
      </div>

      <div className="space-y-1">
        {CREDENTIAL_FIELDS.map((field) => {
          const configured = hasKey[field.kind]
          const isClearing = clears[field.kind]
          const clearDisabled = !canClear[field.kind] || isClearing
          return (
            <SettingRow
              key={field.kind}
              htmlFor={field.inputId}
              title={
                <span className="flex flex-wrap items-center gap-2">
                  <KeyRound className="h-3.5 w-3.5 shrink-0 text-ink-tertiary" aria-hidden="true" />
                  <span>{field.label}</span>
                  <Badge variant={isClearing ? "destructive" : configured ? "secondary" : "outline"}>
                    {isClearing ? "待清除" : configured ? "已配置" : "未配置"}
                  </Badge>
                </span>
              }
              description={
                <>
                  {field.hint}
                  {isClearing ? (
                    <span className="mt-1 block text-destructive">保存后将删除设置中保存的该项 Key；部署环境变量仍可能生效。</span>
                  ) : null}
                </>
              }
              controlWidthClassName="sm:max-w-xl"
            >
              {(descriptionId) => (
                <div className="flex w-full flex-col gap-2 sm:flex-row">
                  <Input
                    id={field.inputId}
                    type="password"
                    autoComplete="off"
                    aria-label={field.label}
                    aria-describedby={descriptionId}
                    value={drafts[field.draftKey]}
                    placeholder={isClearing ? "输入新 Key 可改为替换" : "输入新 Key 替换（留空不修改）"}
                    onChange={(event) => onDraftChange(field.kind, event.target.value)}
                    className="min-w-0 flex-1"
                  />
                  {isClearing ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`取消清除 ${field.label}`}
                      onClick={() => onCancelClear(field.kind)}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                      保留已保存密钥
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`清除 ${field.label}`}
                      onClick={() => onClear(field.kind)}
                      disabled={clearDisabled}
                    >
                      清除
                    </Button>
                  )}
                </div>
              )}
            </SettingRow>
          )
        })}
      </div>

      <SettingRow
        title="允许 Supadata 无字幕时自动转写"
        description="默认使用 Supadata 原生字幕（mode=native）；开启后，无字幕视频会改用 mode=auto，可能调用 AI 语音转写并产生额外费用。"
      >
        {(descriptionId) => (
          <Switch
            aria-label="允许 Supadata 无字幕时自动转写"
            aria-describedby={descriptionId}
            checked={supadataAllowAuto}
            onCheckedChange={(value) => onSupadataAllowAutoChange(Boolean(value))}
          />
        )}
      </SettingRow>

      <SettingRow
        title="启用 Jina Reader 云端网页回退"
        description="默认关闭。本地网页读取失败时，回退到 r.jina.ai 云端读取 Markdown；Jina Reader 会把目标网页地址发送给第三方，请仅对可共享的网址开启。"
      >
        {(descriptionId) => (
          <Switch
            aria-label="启用 Jina Reader 云端网页回退"
            aria-describedby={descriptionId}
            checked={jinaFallbackEnable}
            onCheckedChange={(value) => onJinaFallbackEnableChange(Boolean(value))}
          />
        )}
      </SettingRow>
    </div>
  )
}
