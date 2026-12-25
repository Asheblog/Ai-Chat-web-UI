'use client'

import { useState } from 'react'
import { ExternalLink, ImageOff } from 'lucide-react'
import type { WebSearchHit } from '@aichat/shared/chat-stream-contract'
import { cn } from '@/lib/utils'
import { ProcessEmptyState } from './notices'

const isHttpUrl = (value: string | undefined): value is string => {
  if (!value) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

const LINK_CLASS =
  'min-w-0 text-foreground underline-offset-2 hover:underline [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

function HitSourceLink({ hit }: { hit: WebSearchHit }) {
  const label = hit.title || hit.url
  const trimmed = hit.url.trim()
  if (!isHttpUrl(trimmed)) {
    return <span className={cn(LINK_CLASS, 'text-muted-foreground')}>{label}</span>
  }
  return (
    <a href={trimmed} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
      {label}
    </a>
  )
}

const collectImageCandidates = (hit: WebSearchHit): string[] => {
  const raw = [hit.thumbnailUrl, hit.imageUrl, hit.originImageUrl]
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (!isHttpUrl(item)) continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function HitThumbnail({
  candidates,
  alt,
  fallbackLabel,
}: {
  candidates: string[]
  alt: string
  fallbackLabel: string
}) {
  const [candidateIndex, setCandidateIndex] = useState(0)
  const [failed, setFailed] = useState(false)
  const activeSrc = candidates[candidateIndex]
  if (failed || !activeSrc) {
    return (
      <div
        role="img"
        aria-label={`${fallbackLabel}：${alt}`}
        className="flex aspect-[4/3] w-full flex-col items-center justify-center gap-1 rounded-md border border-dashed border-border bg-surface px-2 text-center text-micro text-muted-foreground"
      >
        <ImageOff aria-hidden className="h-4 w-4 text-ink-tertiary" />
        <span>{fallbackLabel}</span>
      </div>
    )
  }
  return (
    <img
      src={activeSrc}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      className="aspect-[4/3] w-full rounded-md border border-border object-cover"
      onError={() => {
        if (candidateIndex + 1 < candidates.length) {
          setCandidateIndex(candidateIndex + 1)
        } else {
          setFailed(true)
        }
      }}
    />
  )
}

function ToggleHitsButton({
  hitsCount,
  previewLimit,
  showAllHits,
  onToggleShowAll,
}: {
  hitsCount: number
  previewLimit: number
  showAllHits: boolean
  onToggleShowAll: () => void
}) {
  if (hitsCount <= previewLimit) return null
  return (
    <button
      type="button"
      onClick={onToggleShowAll}
      aria-expanded={showAllHits}
      className="mt-1 inline-flex min-h-11 w-full cursor-pointer items-center justify-center rounded-lg border border-border bg-surface px-2.5 text-caption font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {showAllHits ? '收起命中' : `展开其余 ${hitsCount - previewLimit} 条命中`}
    </button>
  )
}

function CompactHitItem({ hit }: { hit: WebSearchHit }) {
  const candidates = collectImageCandidates(hit)
  const thumb = candidates[0]
  return (
    <li className="flex min-w-0 items-start gap-1.5 text-caption">
      {thumb ? (
        <HitThumbnail
          key={thumb}
          candidates={candidates}
          alt={hit.imageAlt || hit.title || '搜索结果图片'}
          fallbackLabel="预览已过期或无法加载"
        />
      ) : (
        isHttpUrl(hit.url.trim()) && (
          <ExternalLink aria-hidden className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
        )
      )}
      {thumb && isHttpUrl(hit.url.trim()) && (
        <ExternalLink aria-hidden className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
      )}
      <HitSourceLink hit={hit} />
    </li>
  )
}

export function ProcessHitsSection({
  hits,
  isImageSearch,
  showAllHits,
  onToggleShowAll,
  previewLimit,
}: {
  hits: WebSearchHit[]
  isImageSearch: boolean
  showAllHits: boolean
  onToggleShowAll: () => void
  previewLimit: number
}) {
  const visibleHits = showAllHits ? hits : hits.slice(0, previewLimit)
  const hasAnyImage = isImageSearch || hits.some((hit) => collectImageCandidates(hit).length > 0)

  if (!hasAnyImage) {
    return (
      <section className="flex flex-col gap-1">
        <h4 className="text-caption font-medium text-foreground">{`命中 ${hits.length} 条`}</h4>
        <ul className="flex flex-col gap-1">
          {visibleHits.map((hit, index) => (
            <li key={index} className="flex min-w-0 items-start gap-1 text-caption">
              {isHttpUrl(hit.url.trim()) && (
                <ExternalLink aria-hidden className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
              )}
              <HitSourceLink hit={hit} />
            </li>
          ))}
        </ul>
        <ToggleHitsButton
          hitsCount={hits.length}
          previewLimit={previewLimit}
          showAllHits={showAllHits}
          onToggleShowAll={onToggleShowAll}
        />
      </section>
    )
  }

  if (!isImageSearch) {
    return (
      <section className="flex flex-col gap-1">
        <h4 className="text-caption font-medium text-foreground">{`命中 ${hits.length} 条`}</h4>
        <ul className="flex flex-col gap-1.5">
          {visibleHits.map((hit, index) => (
            <CompactHitItem key={index} hit={hit} />
          ))}
        </ul>
        <ToggleHitsButton
          hitsCount={hits.length}
          previewLimit={previewLimit}
          showAllHits={showAllHits}
          onToggleShowAll={onToggleShowAll}
        />
      </section>
    )
  }

  return (
    <section className="flex flex-col gap-1.5">
      <h4 className="text-caption font-medium text-foreground">{`命中 ${hits.length} 条`}</h4>
      <p className="text-micro text-muted-foreground">
        部分图片为临时外链（有效期 7 天），过期后可直接访问来源页。
      </p>
      {visibleHits.length === 0 ? (
        <ProcessEmptyState title="本次检索未返回图片。" hint="可以调整描述后重试，或直接访问已给出的来源页。" />
      ) : (
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {visibleHits.map((hit, index) => {
          const candidates = collectImageCandidates(hit)
          return (
            <li
              key={index}
              className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-surface p-2 text-caption"
            >
              <HitThumbnail
                key={candidates.join('|')}
                candidates={candidates}
                alt={hit.imageAlt || hit.title || '搜索结果图片'}
                fallbackLabel="预览已过期或无法加载"
              />
              <div className="flex min-w-0 items-start gap-1">
                {isHttpUrl(hit.url.trim()) && (
                  <ExternalLink aria-hidden className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
                )}
                <HitSourceLink hit={hit} />
              </div>
            </li>
          )
        })}
      </ul>
      )}
      <ToggleHitsButton
        hitsCount={hits.length}
        previewLimit={previewLimit}
        showAllHits={showAllHits}
        onToggleShowAll={onToggleShowAll}
      />
    </section>
  )
}
