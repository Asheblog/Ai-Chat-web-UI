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

  it('图片检索未返回命中时仍展示空态和 7 天临时外链提示', async () => {
    const user = userEvent.setup()
    render(<ProcessWorkspaceEntry {...baseProps([baseEvent({ hits: [] })])} />)
    await user.click(screen.getByRole('button', { name: /查看过程/ }))
    await user.click(screen.getByRole('button', { name: /以图搜图：找原图/ }))

    expect(screen.getByRole('heading', { name: '命中 0 条' })).toBeInTheDocument()
    expect(screen.getByText(/有效期 7 天/)).toBeInTheDocument()
    expect(screen.getByText('本次检索未返回图片。')).toBeInTheDocument()
  })

  it('图片检索命中没有可用图片地址时展示到期占位，而非破图', async () => {
    const user = userEvent.setup()
    const noImageHit = baseEvent({
      hits: [
        {
          title: '仅标题命中',
          url: 'https://example.com/no-image',
          thumbnailUrl: 'ftp://files.example.com/thumb.jpg',
          imageAlt: '',
        },
      ],
    })
    render(<ProcessWorkspaceEntry {...baseProps([noImageHit])} />)
    await user.click(screen.getByRole('button', { name: /查看过程/ }))
    await user.click(screen.getByRole('button', { name: /以图搜图：找原图/ }))

    const placeholder = screen.getByRole('img', { name: '预览已过期或无法加载：仅标题命中' })
    expect(placeholder).toHaveTextContent('预览已过期或无法加载')
    expect(document.querySelector('img')).toBeNull()
    expect(screen.getByText(/有效期 7 天/)).toBeInTheDocument()
  })

  it('无图普通命中的非 HTTP(S) 来源显示为文本，合法链接带可见焦点环且标题可换行', async () => {
    const longTitle = '文化和旅游部发布国庆中秋假期全国文化和旅游市场运行情况与重点景区预约入园及夜间文旅消费安全提示以及各地公共文化场馆延长开放时间安排和跨区域出行服务保障措施说明'
    const event = baseEvent({
      tool: 'web_search',
      identifier: 'web_search',
      query: '新闻',
      hits: [
        { title: '合法纯文本命中', url: '  https://example.com/plain  ', snippet: '无配图' },
        { title: longTitle, url: 'data:text/html,blocked', snippet: '不安全协议' },
      ],
    })
    const user = userEvent.setup()
    render(<ProcessWorkspaceEntry {...baseProps([event])} />)
    await user.click(screen.getByRole('button', { name: /查看过程/ }))
    await user.click(screen.getByRole('button', { name: /联网搜索：新闻/ }))

    const link = screen.getByRole('link', { name: '合法纯文本命中' })
    expect(link).toHaveAttribute('href', 'https://example.com/plain')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(link.className).toContain('focus-visible:ring-2')
    expect(link.className).toContain('focus-visible:ring-ring')
    expect(link.className).toContain('[overflow-wrap:anywhere]')
    expect(screen.queryByRole('link', { name: longTitle })).toBeNull()
    expect(screen.getByText(longTitle)).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
  })

  it.each([
    ['普通有图命中', { tool: 'web_search', identifier: 'web_search', query: '新闻' }, true, /联网搜索：新闻/],
    ['普通无图命中', { tool: 'web_search', identifier: 'web_search', query: '新闻' }, false, /联网搜索：新闻/],
    ['图片命中', { tool: 'web_search', identifier: 'web_search', query: '配图', details: { scope: 'image' } }, true, /图片检索：配图/],
  ])('%s只给 HTTP(S) 来源页生成可点击外链', async (_label, override, withThumb, buttonName) => {
    const user = userEvent.setup()
    const event = baseEvent({
      ...override,
      hits: [
        {
          title: '可打开的来源页',
          url: 'https://example.com/article',
          thumbnailUrl: withThumb ? 'https://example.com/thumb.jpg' : undefined,
          imageAlt: '来源缩略图',
        },
        {
          title: '不可点击的来源页',
          url: 'ftp://files.example.com/article',
          thumbnailUrl: withThumb ? 'https://example.com/thumb-2.jpg' : undefined,
          imageAlt: '来源缩略图 2',
        },
      ],
    })
    render(<ProcessWorkspaceEntry {...baseProps([event])} />)
    await user.click(screen.getByRole('button', { name: /查看过程/ }))
    await user.click(screen.getByRole('button', { name: buttonName }))

    expect(screen.getByRole('link', { name: '可打开的来源页' })).toHaveAttribute(
      'href',
      'https://example.com/article',
    )
    expect(screen.queryByRole('link', { name: '不可点击的来源页' })).toBeNull()
    expect(screen.getByText('不可点击的来源页')).toBeInTheDocument()
  })
})
