import { buildAgentUrlReaderConfig } from '../agent-tool-config'

describe('URL reader enhancements configuration', () => {
  test('parses YouTube, Supadata and Jina keys plus opt-in switches', () => {
    const config = buildAgentUrlReaderConfig(
      {
        url_reader_youtube_api_key: 'yt-key',
        url_reader_supadata_api_key: 'supa-key',
        url_reader_supadata_allow_auto: 'true',
        url_reader_jina_fallback_enable: 'true',
        url_reader_jina_api_key: 'jina-key',
      },
      {},
    )
    expect(config).toMatchObject({
      youtubeApiKey: 'yt-key',
      supadataApiKey: 'supa-key',
      supadataAllowAuto: true,
      enableJinaFallback: true,
      jinaApiKey: 'jina-key',
    })
  })

  test('defaults auto transcription and Jina fallback to disabled and supports env fallbacks', () => {
    expect(buildAgentUrlReaderConfig({}, {})).toMatchObject({
      youtubeApiKey: undefined,
      supadataApiKey: undefined,
      supadataAllowAuto: false,
      enableJinaFallback: false,
      jinaApiKey: undefined,
    })
    expect(
      buildAgentUrlReaderConfig(
        {},
        {
          YOUTUBE_API_KEY: 'env-yt',
          SUPADATA_API_KEY: 'env-supa',
          JINA_API_KEY: 'env-jina',
          URL_READER_SUPADATA_ALLOW_AUTO: 'false',
          URL_READER_JINA_FALLBACK_ENABLE: 'true',
        },
      ),
    ).toMatchObject({
      youtubeApiKey: 'env-yt',
      supadataApiKey: 'env-supa',
      supadataAllowAuto: false,
      enableJinaFallback: true,
      jinaApiKey: 'env-jina',
    })
  })
})
