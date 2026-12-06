import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const finite = Number.isFinite
const nonnegative = n => finite(n) && n >= 0
const stages = ['prepare', 'tile-manifest', 'copy', 'worker-ready', 'post-message']
const workerStages = ['rehydrate', 'resources', 'zip']
const nativeStages = ['request', 'queue', 'archive', 'metadata']

// One renderer clock per file. Never merge unrelated sessions, project names, paths or raw contexts.
export function rasterSaveReport(run, { requireNative = false } = {}) {
  const { summary: sample, intervals } = run.data ?? {}
  const save = run.save ?? run.row?.save
  if (typeof save !== 'boolean' || !sample || !intervals || !Array.isArray(run.events)) throw new Error('Expected one completed rasterRun')
  const issues = new Set(), traceEvents = [], saves = [], metrics = {}
  const span = (tid, name, start, duration, args = {}) => {
    if (!nonnegative(start) || !nonnegative(duration)) throw new Error(`Invalid ${name} interval`)
    traceEvents.push({ pid: 1, tid, cat: 'raster-save', name, ph: 'X', ts: Math.round(start * 1000), dur: Math.round(duration * 1000), args })
  }
  for (const [i, label] of ['frame interval', 'input wait', 'input handler', 'UI snapshot', 'encode Worker'].entries()) {
    traceEvents.push({ pid: 1, tid: i + 1, name: 'thread_name', ph: 'M', args: { name: label } })
  }
  if (sample.segments !== 1 || sample.reason === 'pagehide') issues.add('interrupted-capture')
  for (const [i, name] of ['frame', 'wait', 'handler'].entries()) {
    const values = intervals[name], s = sample[name]
    if (!Array.isArray(values) || values.length > 8192 * 2 || values.length !== 2 * s?.samples) throw new Error(`Invalid ${name} samples`)
    if (!s.samples || s.dropped) issues.add(`incomplete-${name}`)
    metrics[name] = Object.fromEntries(['samples','dropped','p50Ms','p95Ms','p99Ms','maxMs','overOneBudget','overTwoBudgets'].map(k => [k, finite(s[k]) ? s[k] : null]))
    for (let j = 0; j < values.length; j += 2) span(i + 1, name, values[j], values[j + 1])
  }
  const events = run.events
  if (new Set(events.map(e => e.sessionId)).size > 1) throw new Error('Mixed renderer sessions')
  if (!save && events.some(e => e.name === 'project.encode.worker' || e.name.startsWith('recovery.'))) issues.add('unexpected-save')
  const starts = events.filter(e => e.kind === 'operation-start' && e.name === 'recovery.autosave')
  if (save && starts.length !== 1) issues.add('expected-one-save')
  for (const start of starts) {
    const id = start.detail.operationId, index = saves.length + 1
    const forSave = events.filter(e => typeof id === 'string' && e.detail.saveId === id)
    const end = events.find(e => e.kind === 'operation-end' && e.name === start.name && e.detail.operationId === id)
    if (end?.detail.outcome !== 'ok' || end.detail.skipped) issues.add('save-not-completed')
    const encoder = forSave.find(e => e.name === 'project.encode.worker' && e.kind === 'operation-start')
    const encStages = encoder ? events.filter(e => e.name === encoder.name && e.kind === 'operation-stage' && e.detail.operationId === encoder.detail.operationId) : []
    const sync = encStages.filter(e => e.detail.domain === 'renderer' && e.detail.timing === 'sync' && stages.includes(e.detail.stage))
    for (const {detail: d} of sync) span(4, d.stage, d.startTimeMs, d.durationMs, { save: index })
    const copies = sync.filter(e => e.detail.stage === 'copy').map(e => e.detail)
    if (!copies.length || copies.some(c => !nonnegative(c.copiedBytes))) issues.add('missing-copy')
    if (copies.some(c => c.startTimeMs < sample.startTimeMs || c.startTimeMs + c.durationMs > sample.endTimeMs)) issues.add('copy-outside-capture')
    const worker = encStages.find(e => e.detail.stage === 'worker-encode'), w = worker?.detail
    const post = sync.find(e => e.detail.stage === 'post-message')?.detail
    const durations = {}, overlap = []
    let aligned = true
    for (const key of workerStages) {
      const duration = w?.[`${key}Ms`], localStart = w?.[`${key}StartMs`]
      durations[key] = nonnegative(duration) ? duration : null
      const t = localStart + w?.workerToRendererOffsetMs
      // 1 ms tolerance for cross-context timer quantization and rounded event timestamps.
      if (!post || !nonnegative(localStart) || !finite(w?.workerToRendererOffsetMs) || !nonnegative(duration) || !nonnegative(t) || t < post.startTimeMs - 1 || t + duration > worker.monotonicMs + 1) { aligned = false; continue }
      span(5, key, t, duration, { save: index })
    }
    for (let i = 0; i < intervals.frame.length; i += 2) {
      const t = intervals.frame[i], d = intervals.frame[i + 1]
      if (d > 0 && copies.some(c => c.durationMs > 0 && t < c.startTimeMs + c.durationMs && t + d > c.startTimeMs)) overlap.push(d)
    }
    const native = forSave.find(e => e.name === 'recovery.native.write')?.detail
    const nativeMs = Object.fromEntries(nativeStages.map(k => [k, nonnegative(native?.[`${k}Ms`]) ? native[`${k}Ms`] : null]))
    if (requireNative && Object.values(nativeMs).includes(null)) issues.add('missing-native-write')
    saves.push({ index, copyMs: copies.length ? copies.reduce((n, c) => n + c.durationMs, 0) : null,
      copiedBytes: copies.length && copies.every(c => nonnegative(c.copiedBytes)) ? copies.reduce((n, c) => n + c.copiedBytes, 0) : null, overlappingFrameMs: overlap,
      workerMs: durations, workerClockAligned: aligned, nativeMs })
  }
  return { summary: { version: 1, save, refreshHz: sample.refreshHz, segments: sample.segments, invalidTimestamps: sample.invalidTimestamps,
    metrics, saves, issues: [...issues] }, trace: { traceEvents, displayTimeUnit: 'ms' } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input, output, flag] = process.argv.slice(2)
  if (!input || !output || (flag && flag !== '--native')) throw new Error('Usage: node scripts/raster-save-report.mjs run.json NEW_OUTPUT_DIR [--native]')
  const report = rasterSaveReport(JSON.parse(await readFile(input, 'utf8')), { requireNative: flag === '--native' })
  await mkdir(output, { mode: 0o700 }) // Refuse to overwrite previous evidence.
  for (const key of ['summary','trace']) await writeFile(join(output, `raster-save-${key}.json`), JSON.stringify(report[key]), { flag: 'wx', mode: 0o600 })
  if (report.summary.issues.length) { console.error(report.summary.issues.join(', ')); process.exitCode = 1 }
}
