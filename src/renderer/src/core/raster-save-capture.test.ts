import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configureRuntimeDiagnostics, setRuntimeDiagnosticCollection } from './runtime-diagnostics'
import { captureRasterPointer, startRasterSaveCapture } from './raster-save-capture'

describe('foreground raster save capture', () => {
  const frames = new Map<number, FrameRequestCallback>()
  let id = 0
  const tick = (at: number) => {
    expect(frames.size).toBe(1)
    const [key, callback] = [...frames][0]
    frames.delete(key); callback(at)
  }
  beforeEach(() => {
    vi.useFakeTimers()
    setRuntimeDiagnosticCollection(true); configureRuntimeDiagnostics(() => {})
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frames.set(++id, fn); return id })
    vi.stubGlobal('cancelAnimationFrame', (key: number) => { frames.delete(key) })
  })
  afterEach(() => {
    setRuntimeDiagnosticCollection(false); configureRuntimeDiagnostics(null); setRuntimeDiagnosticCollection(true)
    frames.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers()
  })

  it('excludes hidden and unfocused gaps and stops requesting frames at the deadline', async () => {
    const capture = startRasterSaveCapture(60, 2000)
    tick(10); tick(26)
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(frames.size).toBe(0)
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    tick(500); tick(535)
    window.dispatchEvent(new Event('blur')); expect(frames.size).toBe(0)
    window.dispatchEvent(new Event('focus')); tick(800)
    vi.advanceTimersByTime(2000)
    const data = await capture.finished
    expect(data?.intervals.frame).toEqual([10, 16, 500, 35])
    expect(data?.summary.frame).toMatchObject({ samples: 2, overOneBudget: 1, overTwoBudgets: 1 })
    window.dispatchEvent(new Event('focus')); expect(frames.size).toBe(0)
  })

  it('separates wait and handler time, including a throwing handler and an invalid timestamp', async () => {
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const capture = startRasterSaveCapture(120)
    const input = captureRasterPointer(() => { now += 4; throw new Error('tool') })
    expect(() => input({ timeStamp: 94 })).toThrow('tool')
    expect(() => input({ timeStamp: NaN })).toThrow('tool')
    capture.stop()
    const data = await capture.finished
    expect(data?.intervals.wait).toEqual([94, 6]); expect(data?.intervals.handler).toEqual([100, 4, 104, 4])
    expect(data?.summary.invalidTimestamps).toBe(1)
  })

  it('drops the session when diagnostics are disabled', async () => {
    const capture = startRasterSaveCapture(60)
    setRuntimeDiagnosticCollection(false)
    expect(await capture.finished).toBeNull(); expect(frames.size).toBe(0)
    expect(() => startRasterSaveCapture(60)).toThrow()
  })
})
