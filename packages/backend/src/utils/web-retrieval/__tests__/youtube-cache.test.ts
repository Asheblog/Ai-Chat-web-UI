import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { YoutubeDiskCache } from '../youtube-cache'

test('concurrent writes of the same entry use distinct temporary files', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-cache-test-'))
  const cache = new YoutubeDiskCache<string>({ cacheDir })
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1000)
  const write = jest.spyOn(fs, 'writeFile')
  try {
    await Promise.all([cache.set('same', 'first', 1000), cache.set('same', 'second', 1000)])
    expect(write).toHaveBeenCalledTimes(2)
    expect(write.mock.calls[0][0]).not.toBe(write.mock.calls[1][0])
    expect(['first', 'second']).toContain(await cache.get('same'))
    expect(await fs.readdir(cacheDir)).toEqual([expect.stringMatching(/\.json$/)])
  } finally {
    write.mockRestore()
    clock.mockRestore()
    await fs.rm(cacheDir, { recursive: true, force: true })
  }
})
