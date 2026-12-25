import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ProcessWorkspaceEntry } from '../process-workspace-entry'
import type { ProcessWorkspaceEntryProps } from '../types'
import type { MessageMeta, ToolEvent } from '@/types'

const meta = (override: Partial<MessageMeta> = {}): MessageMeta => ({
  id: 101,
  sessionId: 5,
  stableKey: 'msg-101',
  role: 'assistant',
  createdAt: '2026-11-14T10:00:00Z',
  reasoningStatus: 'done',
  reasoningDurationSeconds: 10,
  ...override,
})

const baseEvent = (override: Partial<ToolEvent> = {}): ToolEvent => ({
  id: 'call-img',
  callId: 'call-img',
  sessionId: 5,
  messageId: 101,
  tool: 'reverse_image_search',
  identifier: 'reverse_image_search',
  stage: 'result',
  status: 'success',
  createdAt: Date.parse('2026-11-14T10:00:05Z'),
  updatedAt: Date.parse('2026-11-14T10:00:05Z'),
  query: '找原图',
  hits: [
    {
      title: '原始来源页',
      url: 'https://example.com/source',
      snippet: '匹配描述',
      imageUrl: 'https://ds-temp.example.com/img-2',
      thumbnailUrl: 'https://ds-temp.example.com/thumb-1',
      originImageUrl: 'https://origin.example.com/img-3',
      imageAlt: '匹配海报',
    },
  ],
  ...override,
})

const baseProps = (toolEvents: ToolEvent[]): ProcessWorkspaceEntryProps => ({
  meta: meta(),
  reasoningRaw: '正在以图搜图。',
  toolEvents,
  content: '这是最终回答。',
  artifacts: [],
  coverage: { trace: { status: 'complete', startedAt: 1, turnEndedAt: 2 } },
})

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('过程面板图片命中预览', () => {
  it('渲染 reverse_image_search 缩略图与来源页链接，并在加载失败时依次回退到 originImageUrl', async () => {
    const user = userEvent.setup()
    render(<ProcessWorkspaceEntry {...baseProps([baseEvent()])} />)
    await user.click(screen.getByRole('button', { name: /查看过程/ }))
    await user.click(screen.getByRole('button', { name: /以图搜图：找原图/ }))

    const img = screen.getByRole('img', { name: '匹配海报' }) as HTMLImageElement
    expect(img.src).toBe('https://ds-temp.example.com/thumb-1')

    fireEvent.error(img)
    const second = screen.getByRole('img', { name: '匹配海报' }) as HTMLImageElement
    expect(second.src).toBe('https://ds-temp.example.com/img-2')

    fireEvent.error(second)
    const third = screen.getByRole('img', { name: '匹配海报' }) as HTMLImageElement
    expect(third.src).toBe('https://origin.example.com/img-3')

    fireEvent.error(third)
    expect(screen.getByRole('img', { name: /预览已过期或无法加载：匹配海报/ })).toBeInTheDocument()

    const link = screen.getByRole('link', { name: '原始来源页' })
    expect(link).toHaveAttribute('href', 'https://example.com/source')
    expect(screen.getByText(/有效期 7 天/)).toBeInTheDocument()
  })

  it('渲染 web_search(scope="image") 图片缩略图', async () => {
    const user = userEvent.setup()
    const imageSearchEvent = baseEvent({
      id: 'call-ws',
      callId: 'call-ws',
      tool: 'web_search',
      identifier: 'web_search',
      query: '新闻配图',
      details: { scope: 'image' },
    })
    render(<ProcessWorkspaceEntry {...baseProps([imageSearchEvent])} />)
    await user.click(screen.getByRole('button', { name: /查看过程/ }))
    await user.click(screen.getByRole('button', { name: /图片检索：新闻配图/ }))

    const img = screen.getByRole('img', { name: '匹配海报' }) as HTMLImageElement
    expect(img.src).toBe('https://ds-temp.example.com/thumb-1')
    const section = img.closest('section')
    expect(section).not.toBeNull()
    expect(within(section as HTMLElement).getByRole('link', { name: '原始来源页' })).toBeInTheDocument()
  })
})
