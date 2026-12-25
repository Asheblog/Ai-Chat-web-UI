import { extractLatestUserImagesFromMessages } from '../chat-images'

describe('extractLatestUserImagesFromMessages', () => {
  test('returns images from the latest user message that actually carries attachments', () => {
    const messages = [
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,old' } }],
      },
      { role: 'assistant', content: 'reply' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'now' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,ZnJlc2g=' } },
        ],
      },
      { role: 'assistant', content: 'later reply' },
      { role: 'user', content: [{ type: 'text', text: 'follow up without image' }] },
    ]

    expect(extractLatestUserImagesFromMessages(messages)).toEqual([
      { mime: 'image/png', data: 'ZnJlc2g=' },
    ])
  })

  test('preserves image order and supports Anthropic source and string image_url forms', () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: 'data:IMAGE/PNG;base64, AAA ' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64, BBB ' } },
          { type: 'image', source: { media_type: 'IMAGE/WEBP', data: ' CCC ' } },
        ],
      },
    ]

    expect(extractLatestUserImagesFromMessages(messages)).toEqual([
      { mime: 'image/png', data: 'AAA' },
      { mime: 'image/jpeg', data: 'BBB' },
      { mime: 'image/webp', data: 'CCC' },
    ])
  })

  test('ignores remote URLs and malformed content instead of returning them as attachment data', () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          { type: 'image_url', image_url: { url: 'data:text/plain;base64,abc' } },
        ],
      },
    ]
    expect(extractLatestUserImagesFromMessages(messages)).toEqual([])
    expect(extractLatestUserImagesFromMessages([])).toEqual([])
  })
})
