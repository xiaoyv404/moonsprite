import test from 'node:test'
import assert from 'node:assert/strict'
import { rasterSaveReport } from './raster-save-report.mjs'

const metric = { samples: 1, dropped: 0 }
const data = { summary: { segments: 1, refreshHz: 60, startTimeMs: 10, endTimeMs: 100, frame: metric, wait: metric, handler: metric },
  intervals: { frame: [20, 30], wait: [30, 7], handler: [37, 2] } }
const event = (name, kind, detail, monotonicMs = 80) => ({ name, kind, detail, monotonicMs, sessionId: 'secret-session' })
const worker = (stage, more) => event('project.encode.worker','operation-stage',{ stage, operationId:'enc', ...more })
const events = [
  event('recovery.autosave','operation-start',{ operationId:'save' }),
  event('project.encode.worker','operation-start',{ saveId:'save', operationId:'enc' }),
  worker('copy',{ domain:'renderer', timing:'sync', startTimeMs:30, durationMs:5, copiedBytes:4096 }),
  worker('post-message',{ domain:'renderer', timing:'sync', startTimeMs:40, durationMs:1 }),
  event('recovery.autosave','operation-end',{ operationId:'save', outcome:'ok' })
]
const timed = { workerToRendererOffsetMs:40, rehydrateStartMs:2, rehydrateMs:1, resourcesStartMs:4, resourcesMs:8, zipStartMs:15, zipMs:1 }
test('sums copy batches but counts an overlapping frame only once', () => {
  const batch = worker('copy',{ domain:'renderer', timing:'sync', startTimeMs:37, durationMs:2, copiedBytes:256 })
  const [save] = rasterSaveReport({save:true, data, events:[...events, batch]}).summary.saves
  assert.equal(save.copiedBytes, 4352); assert.equal(save.copyMs, 7); assert.deepEqual(save.overlappingFrameMs, [30])
})
test('aligns only correlated measurements, converts trace times to microseconds, omits context', () => {
  const r = rasterSaveReport({ save:true, data, events:[...events,worker('worker-encode',timed),
    event('recovery.native.write','operation-stage',{ saveId:'other', requestMs:999 }),
    event('recovery.native.write','operation-stage',{ saveId:'save', requestMs:3, queueMs:4, archiveMs:5, metadataMs:6, path:'secret-path' })] }, {requireNative:true})
  assert.deepEqual(r.summary.issues,[])
  assert.deepEqual(r.summary.saves[0].overlappingFrameMs,[30])
  assert.equal(r.summary.saves[0].nativeMs.request,3)
  assert.equal(r.trace.traceEvents.find(e => e.name === 'resources').ts,44000)
  assert.doesNotMatch(JSON.stringify(r),/secret-/)
})
test('legacy durations and implausible worker clocks never fabricate aligned spans', () => {
  for (const timing of [{zipMs:2},{...timed,workerToRendererOffsetMs:1000}]) {
    const r = rasterSaveReport({save:true, data, events:[...events, worker('worker-encode',timing)]},{requireNative:true})
    assert.deepEqual(r.summary.issues,['missing-native-write']); assert.equal(r.summary.saves[0].workerClockAligned,false)
    assert.equal(r.trace.traceEvents.some(e=>e.tid===5 && e.ph==='X'),false)
  }
})
test('rejects malformed intervals and distinguishes controls from incomplete save runs', () => {
  assert.deepEqual(rasterSaveReport({save:true,data,events:[]}).summary.issues,['expected-one-save'])
  assert.ok(rasterSaveReport({save:false,data,events}).summary.issues.includes('unexpected-save'))
  assert.throws(()=>rasterSaveReport({save:false,data:{...data,intervals:{...data.intervals,wait:[2]}},events:[]}))
})
