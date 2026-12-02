import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  getLogConfig,
  setLogConfig,
  startLogRetentionCleanup,
  stopLogRetentionCleanup,
} from '../logger'

describe('logger retention cleanup scheduler', () => {
  let tmpDir: string
  let originalConfig: ReturnType<typeof getLogConfig>

  beforeEach(() => {
    originalConfig = getLogConfig()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aichat-log-ret-'))
    setLogConfig({
      logDir: tmpDir,
      retentionDays: 7,
      toFile: false,
    })
  })

  afterEach(() => {
    stopLogRetentionCleanup()
    setLogConfig(originalConfig)
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('registers an unrefed interval and removes expired system-*.log files', () => {
    const oldLog = path.join(tmpDir, 'system-2020-01-01.log')
    const freshLog = path.join(tmpDir, 'system-2099-01-01.log')
    fs.writeFileSync(oldLog, 'old\n')
    fs.writeFileSync(freshLog, 'fresh\n')
    const oldDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    fs.utimesSync(oldLog, oldDate, oldDate)

    const unrefSpy = jest.fn()
    const origSetInterval = global.setInterval
    const setIntervalSpy = jest
      .spyOn(global, 'setInterval')
      .mockImplementation(((fn: any, ms: any) => {
        const handle = origSetInterval(fn, ms)
        handle.unref = unrefSpy
        return handle
      }) as any)

    try {
      const stop = startLogRetentionCleanup({ intervalMs: 60_000 })
      expect(unrefSpy).toHaveBeenCalledTimes(1)
      expect(fs.existsSync(oldLog)).toBe(false)
      expect(fs.existsSync(freshLog)).toBe(true)
      stop()
    } finally {
      setIntervalSpy.mockRestore()
    }
  })
})
