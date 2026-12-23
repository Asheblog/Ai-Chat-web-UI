"use client"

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
  supadataAllowAuto: boolean
  jinaFallbackEnable: boolean
  onDraftChange: (kind: UrlReaderCredentialKind, value: string) => void
  onClear: (kind: UrlReaderCredentialKind) => void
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
    hint: "用于直接获取 YouTube 视频字幕；默认只用 mode=native（1 credit/条），不触发按分钟计费的 AI 语音转写。",
  },
  {
    kind: "jina",
    draftKey: "jinaApiKey",
    label: "Jina Reader API Key（可选）",
    inputId: "url-reader-key-jina",
    hint: "留空仍可走公开限流（20 RPM）；配置后可提升至免费 500 RPM + 10M 输出 token。",
  },
]

export function UrlReaderEnhancements({
  drafts,
  clears,
  hasKey,
  supadataAllowAuto,
  jinaFallbackEnable,
  onDraftChange,
  onClear,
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
          面向低内存云服务器设计：YouTube 走官方 API + 托管字幕服务，通用网页读取失败时可回退至 Jina Reader，不占用本地浏览器内存；凭据只写不读，留空保存不修改。
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-1 xl:grid-cols-3">
        {CREDENTIAL_FIELDS.map((field) => {
          const configured = hasKey[field.kind]
          const isClearing = clears[field.kind]
          return (
            <div key={field.kind} className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <label className="text-sm font-semibold text-foreground" htmlFor={field.inputId}>
                  {field.label}
                </label>
                <span className="text-xs text-ink-tertiary">
                  {isClearing ? "待清除" : configured ? "已配置" : "未配置"}
                </span>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  id={field.inputId}
                  type="password"
                  autoComplete="off"
                  value={drafts[field.draftKey]}
                  placeholder="留空表示不修改"
                  onChange={(event) => onDraftChange(field.kind, event.target.value)}
                  className="flex-1"
                />
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`清除 ${field.label}`}
                  onClick={() => onClear(field.kind)}
                  disabled={!configured && !drafts[field.draftKey]}
                >
                  清除
                </Button>
              </div>
              {isClearing ? (
                <p className="text-xs text-destructive">保存后将删除该项 Key。</p>
              ) : null}
              <p className="text-xs leading-5 text-ink-tertiary">{field.hint}</p>
            </div>
          )
        })}
      </div>

      <SettingRow
        title="允许 Supadata 无字幕时自动转写"
        description="关闭（默认）：仅拉取原生/自动字幕（mode=native，固定 1 credit/条）；开启后无字幕视频会自动切换 mode=auto 走 AI 语音转写（约 2 credits/分钟）。"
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
        description="本地 HTTP/Trafilatura/Chromium 均不可用或命中 JS_CHALLENGE/429/403 时，回退到 r.jina.ai 云端读取 Markdown；零本地内存占用，默认关闭。"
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
