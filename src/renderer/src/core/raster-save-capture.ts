import { onRuntimeDiagnosticsDisabled, recordRuntimeDiagnostic, runtimeDiagnosticsActive } from './runtime-diagnostics'

// Fixed storage per metric. Retain renderer-clock intervals for comparison with copy spans.
const capacity = 8192
class Intervals {
  readonly values = new Float64Array(capacity * 2)
  count = 0
  dropped = 0
  add(start: number, end: number): void {
    if (this.count === capacity) { this.dropped++; return }
    this.values[this.count * 2] = start
    this.values[this.count++ * 2 + 1] = end - start
  }
  summary(budget: number) {
    const durations = Array.from({ length: this.count }, (_, i) => this.values[i * 2 + 1]).sort((a, b) => a - b)
    const rank = (p: number) => durations[Math.ceil(this.count * p) - 1] ?? null
    return { samples: this.count, dropped: this.dropped, p50Ms: rank(.5), p95Ms: rank(.95), p99Ms: rank(.99), maxMs: rank(1),
      overOneBudget: durations.filter(ms => ms > budget).length, overTwoBudgets: durations.filter(ms => ms > 2 * budget).length }
  }
}

let active: { wait: Intervals; handler: Intervals; invalidTimestamps: number } | null = null
let running = false

/** Wrap only the outer canvas router; internally routed chord transitions are one input. */
export function captureRasterPointer<T extends { timeStamp: number }, R>(handler: (event: T) => R): (event: T) => R {
  return event => {
    const capture = active
    if (!capture) return handler(event)
    const start = performance.now()
    const stamp = event.timeStamp > start ? event.timeStamp - performance.timeOrigin : event.timeStamp
    if (event.timeStamp > 0 && stamp >= 0 && stamp <= start) capture.wait.add(stamp, start)
    else capture.invalidTimestamps++
    try { return handler(event) } finally { capture.handler.add(start, performance.now()) }
  }
}

/** Explicit local profiling window. No listeners, timers or rAF loops before start or after stop. */
export function startRasterSaveCapture(refreshHz: number, durationMs = 15_000) {
  if (!runtimeDiagnosticsActive() || running) throw new Error('Enable diagnostics and finish any previous capture first')
  if (!Number.isFinite(refreshHz) || refreshHz < 1 || refreshHz > 1000 || !Number.isFinite(durationMs) || durationMs < 1 || durationMs > 60_000) throw new RangeError('Invalid capture refresh rate or duration')
  const startTimeMs = performance.now(), frame = new Intervals(), wait = new Intervals(), handler = new Intervals()
  const capture = { wait, handler, invalidTimestamps: 0 }
  let prev: number | null = null, raf: number | null = null, stopped = false, segments = 0
  const tick = (ts: number) => {
    if (active !== capture) return
    if (prev !== null && ts >= prev) frame.add(prev, ts)
    prev = ts
    raf = requestAnimationFrame(tick)
  }
  const pause = () => {
    if (raf !== null) cancelAnimationFrame(raf)
    active = null; prev = null; raf = null
  }
  const resume = () => {
    if (document.hidden || !document.hasFocus()) { pause(); return }
    if (raf !== null) return
    active = capture; segments++; raf = requestAnimationFrame(tick)
  }
  const result = (reason: string) => {
    const endTimeMs = performance.now(), budget = 1000 / refreshHz
    const metrics = { frame, wait, handler }
    const summary = { startTimeMs, endTimeMs, refreshHz, reason, segments, invalidTimestamps: capture.invalidTimestamps,
      frame: frame.summary(budget), wait: wait.summary(budget), handler: handler.summary(budget) }
    for (const key of ['frame', 'wait', 'handler'] as const) recordRuntimeDiagnostic('operation-stage', `raster.capture.${key}`, {
      startTimeMs, endTimeMs, refreshHz, reason, segments, invalidTimestamps: capture.invalidTimestamps, ...summary[key] })
    const intervals = (key: keyof typeof metrics) => Array.from(metrics[key].values.subarray(0, metrics[key].count * 2))
    return { summary, intervals: { frame: intervals('frame'), wait: intervals('wait'), handler: intervals('handler') } }
  }
  let resolve!: (value: ReturnType<typeof result> | null) => void
  const finished = new Promise<ReturnType<typeof result> | null>(done => { resolve = done })
  const stop = (reason = 'manual') => {
    if (stopped) return
    stopped = true; running = false; pause(); clearTimeout(timer); unregister()
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('focus', resume); window.removeEventListener('blur', pause); window.removeEventListener('pagehide', onHide)
    resolve(runtimeDiagnosticsActive() ? result(reason) : null)
  }
  const onHide = () => stop('pagehide')
  const unregister = onRuntimeDiagnosticsDisabled(() => stop('disabled'))
  const timer = setTimeout(() => stop('timeout'), durationMs)
  document.addEventListener('visibilitychange', resume)
  window.addEventListener('focus', resume); window.addEventListener('blur', pause); window.addEventListener('pagehide', onHide)
  running = true; resume()
  return { stop: () => stop(), finished }
}
