"use client"
import { Info, Package, Code2, GitBranch } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import {
  APP_COMMIT_BASE_URL,
  APP_HEAD_COMMIT,
  APP_RELEASE_VERSION,
  APP_UPDATE_DATE,
  APP_UPDATE_NOTES,
  APP_UPDATE_SCOPE,
  APP_VERSION,
  PROJECT_URL,
} from "@/lib/app-meta"

// 关于页面：展示版本信息与更新日志（版本标识由 app-meta 统一维护）
export function AboutPage() {
  return (
    <div className="space-y-4">
      <section className="v2-panel p-4 sm:p-5">
        <div className="mb-4 flex items-start gap-3 border-b border-border pb-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-surface-subtle text-ink-tertiary">
            <Info className="h-5 w-5" />
          </span>
          <div>
            <h2 className="v2-section-title">系统信息</h2>
            <p className="v2-muted-line mt-1">当前版本、构建提交与技术栈。</p>
          </div>
        </div>

        <div className="space-y-3">
        <div className="flex flex-col gap-4 rounded-lg border border-border bg-surface-subtle px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div className="flex items-center gap-3">
            <Package className="w-5 h-5 text-muted-foreground" />
            <h3 className="text-sm font-semibold">版本</h3>
          </div>
          <a
            href={`${APP_COMMIT_BASE_URL}/${APP_HEAD_COMMIT}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex"
            aria-label={`查看提交 ${APP_HEAD_COMMIT}`}
          >
            <Badge variant="secondary" className="font-mono hover:bg-secondary/80">
              {APP_VERSION}
            </Badge>
          </a>
        </div>

        <div className="flex flex-col gap-4 rounded-lg border border-border bg-surface-subtle px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div className="flex items-center gap-3">
            <Code2 className="w-5 h-5 text-muted-foreground" />
            <h3 className="text-sm font-semibold">技术栈</h3>
          </div>
          <div className="flex gap-2">
            <Badge variant="outline">Next.js</Badge>
            <Badge variant="outline">Hono</Badge>
            <Badge variant="outline">SQLite</Badge>
          </div>
        </div>
        </div>
      </section>

      <section className="v2-panel p-4 sm:p-5">
        <div className="mb-4 flex items-start gap-3 border-b border-border pb-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-surface-subtle text-ink-tertiary">
            <GitBranch className="h-5 w-5" />
          </span>
          <div>
            <h2 className="v2-section-title">更新日志</h2>
            <p className="v2-muted-line mt-1">最近的功能更新和修复。</p>
          </div>
        </div>

        <div>
          <ul className="divide-y divide-border/70 text-sm">
            {APP_UPDATE_NOTES.map((item) => (
              <li key={item.commit} className="flex items-start gap-3 py-3 first:pt-0">
                <a
                  href={`${APP_COMMIT_BASE_URL}/${item.commit}`}
                  target="_blank"
                  rel="noreferrer"
                  className="shrink-0 font-mono text-xs text-muted-foreground bg-surface-subtle px-2 py-1 rounded mt-0.5 hover:text-foreground"
                >
                  {item.commit}
                </a>
                <span className="text-muted-foreground leading-relaxed">{item.summary}</span>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t pt-4 text-xs text-muted-foreground">
            <span>以上为 {APP_UPDATE_DATE} {APP_UPDATE_SCOPE}</span>
            <a
              href={`${PROJECT_URL}/releases/tag/v${APP_RELEASE_VERSION}`}
              target="_blank"
              rel="noreferrer"
              className="font-mono hover:text-foreground hover:underline"
            >
              v{APP_RELEASE_VERSION} Release
            </a>
          </div>
        </div>
      </section>
    </div>
  )
}
