import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearMarkdownRenderCache,
  requestMarkdownRender,
  shutdownMarkdownWorker,
} from '@/lib/markdown-worker-client'
import { MARKDOWN_HTML_LRU_MAX_ENTRIES } from '@/lib/markdown-render-cache'

class MockWorker {
  static instances: MockWorker[] = []
  posted: any[] = []
  listeners = new Map<string, Array<(event: any) => void>>()

  constructor() {
    MockWorker.instances.push(this)
    queueMicrotask(() => {
      this.listeners.get('message')?.forEach((fn) => fn({ data: { type: 'ready' } }))
    })
  }

  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  postMessage(payload: any) {
    this.posted.push(payload)
    queueMicrotask(() => {
      this.listeners.get('message')?.forEach((fn) =>
        fn({
          data: {
            jobId: payload.jobId,
            messageId: payload.messageId,
            contentHtml: `<p>${payload.content}</p>`,
            reasoningHtml: payload.reasoning ? `<p>${payload.reasoning}</p>` : null,
            contentVersion: payload.contentVersion,
            reasoningVersion: payload.reasoningVersion,
          },
        }),
      )
    })
  }

  terminate() {}
}

describe('markdown-worker-client bounded HTML LRU cache', () => {
  beforeEach(() => {
    MockWorker.instances = []
    vi.stubGlobal('Worker', MockWorker)
    clearMarkdownRenderCache()
  })

  afterEach(() => {
    shutdownMarkdownWorker()
    vi.unstubAllGlobals()
  })

  it('hits LRU cache across repeated non-streaming renders and echoes caller versions', async () => {
    const first = await requestMarkdownRender({
      messageId: 'share-1',
      content: '**hello**',
      contentVersion: 1,
      reasoningVersion: 0,
      isStreaming: false,
    })
    expect(first.contentHtml).toBe('<p>**hello**</p>')
    expect(MockWorker.instances[0].posted).toHaveLength(1)

    const second = await requestMarkdownRender({
      messageId: 'drawer-9',
      content: '**hello**',
      contentVersion: 5,
      reasoningVersion: 2,
      isStreaming: false,
    })
    expect(second.contentHtml).toBe('<p>**hello**</p>')
    expect(second.contentVersion).toBe(5)
    expect(second.reasoningVersion).toBe(2)
    expect(MockWorker.instances[0].posted).toHaveLength(1)
  })

  it('skips caching streaming renders', async () => {
    await requestMarkdownRender({
      messageId: 'm1',
      content: 'partial',
      contentVersion: 1,
      reasoningVersion: 0,
      isStreaming: true,
    })
    await requestMarkdownRender({
      messageId: 'm1',
      content: 'partial',
      contentVersion: 2,
      reasoningVersion: 0,
      isStreaming: false,
    })
    expect(MockWorker.instances[0].posted).toHaveLength(2)
  })

  it('evicts the oldest entry once exceeding MARKDOWN_HTML_LRU_MAX_ENTRIES', async () => {
    for (let i = 0; i <= MARKDOWN_HTML_LRU_MAX_ENTRIES; i += 1) {
      await requestMarkdownRender({
        messageId: i,
        content: `item-${i}`,
        contentVersion: 1,
        reasoningVersion: 0,
      })
    }
    const postedBefore = MockWorker.instances[0].posted.length
    expect(postedBefore).toBe(MARKDOWN_HTML_LRU_MAX_ENTRIES + 1)

    // Latest entry hits cache
    await requestMarkdownRender({
      messageId: 999,
      content: `item-${MARKDOWN_HTML_LRU_MAX_ENTRIES}`,
      contentVersion: 1,
      reasoningVersion: 0,
    })
    expect(MockWorker.instances[0].posted).toHaveLength(postedBefore)

    // Oldest entry (item-0) was evicted and triggers worker render
    await requestMarkdownRender({
      messageId: 1000,
      content: 'item-0',
      contentVersion: 1,
      reasoningVersion: 0,
    })
    expect(MockWorker.instances[0].posted).toHaveLength(postedBefore + 1)
  })
})
