// Runs inside worker_threads: adapts browser Worker globals, streams timed
// pointer samples into a bundled worker file and measures how far each
// published patch lags the input batch that produced it.
import { parentPort, workerData } from 'node:worker_threads'
import { createHash } from 'node:crypto'

const { file, hz, count, inkMode, route } = workerData
const queue = []
let deliver = null
globalThis.self = globalThis
globalThis.postMessage = (value, transfer) => {
  // Browser Workers accept both an array and { transfer }; structuredClone only an array.
  const list = Array.isArray(transfer) ? transfer : transfer?.transfer ?? []
  const copy = structuredClone(value, list.length ? { transfer: list } : undefined)
  deliver ? deliver({ data: copy }) : queue.push({ data: copy })
}
await import(file)

const colour = { r: 41, g: 121, b: 255, a: 255 }
const axes = { horizontal: false, vertical: false, diagonalUp: false, diagonalDown: false, rotational: false }
const started = performance.now()
const batchAt = []          // input timestamp per move batch, in send order
const pending = []
let index = 0, released = false, finished = false, releaseAt = 0
let patches = 0, patchBytes = 0, lags = [], acks = 0, firstPatchAt = null
// Replay every published packet onto the same blank baseline to compare final pixels.
const width = 6400, words = new Uint32Array(width * 6400)
let resolveDone
const done = new Promise(resolve => { resolveDone = resolve })

const send = request => self.onmessage({ data: route === 'uniform' ? { strokeId: 1, request } : request })

if (route === 'uniform') {
  send({ type: 'begin', config: { width: 6400, height: 6400, size: 64, color: colour, opacityScale: 1, inkMode, shape: 'round', symmetryAxes: axes }, point: { x: 100, y: 100 } })
} else {
  const settings = { tool: 'pencil', brushSize: 64, brushAngle: 0, brushShape: 'round', brushOpacity: 100, perfectPixels: false, inkMode,
    primaryColor: colour, secondaryColor: { ...colour }, brushTexture: 'solid', brushImage: null, brushPaintMode: 'paint', brushDither: undefined,
    brushDynamics: workerData.brushDynamics, symmetryAxes: axes, symmetryCenter: { x: 3200, y: 3200 },
    view: { grid: null, showGrid: false, isoViewEnabled: false, tileRepeatMode: 'off' }, fillKind: 'bucket', brushTextureScale: 1 }
  const drag = { kind: 'draw', start: { x: 100, y: 100 }, last: { x: 100, y: 100 }, tileRepeatPoint: { x: 100, y: 100 }, color: colour, moved: false,
    path: [{ x: 100, y: 100, color: colour, angle: 0, size: 64, opacityScale: 1 }], patternOrigin: { x: 100, y: 100 } }
  send({ type: 'prepare', start: { document: { id: 'bench', width: 6400, height: 6400, pixelFormat: 'rgba32' },
    layer: { width: 6400, height: 6400, offsetX: 0, offsetY: 0, id: 'layer', origin: { x: 0, y: 0 } }, settings, maskLength: 0,
    preferences: { tablet: {}, isoView: {}, gridAlignmentEnabled: false, optimizedRotationEnabled: true }, drag }, reuse: false })
}

function record(points) {
  patches++; patchBytes += points.indices.byteLength + points.before.byteLength + points.after.byteLength
  firstPatchAt ??= performance.now() - started
  for (let i = 0; i < points.count; i++) words[points.indices[i]] = points.after[i]
  // Patches arrive in input order, so pair each with the oldest unpaired batch.
  const input = batchAt.shift()
  if (input !== undefined) lags.push(performance.now() - input)
}
const finish = () => { if (!released) { released = true; releaseAt = performance.now() } send({ type: 'finish' }) }

deliver = ({ data }) => {
  if (route === 'uniform') {
    const { response } = data
    if (response.type === 'need-tiles') {
      const tiles = response.rects.map(rect => ({ ...rect, pixels: new Uint32Array(rect.width * rect.height).fill(0xffffffff) }))
      send({ type: 'tiles', tiles })
    } else if (response.type === 'patch') { record(response.points); acks++; send({ type: 'patch-ack' }) }
    else if (response.type === 'ready') step()
    else if (response.type === 'finished') { finished = true; resolveDone() }
    else if (response.type === 'error') throw new Error(response.message)
  } else {
    if (data.type === 'patch' || data.type === 'patch-batch') {
      for (const patch of data.type === 'patch' ? [data] : data.patches) record(patch.points)
      acks++; send({ type: 'ack' })
    } else if (data.type === 'expanded') send({ type: 'ack' })
    else if (data.type === 'ready') step()
    else if (data.type === 'finished') { finished = true; resolveDone() }
    else if (data.type === 'error') throw new Error(data.type + ': ' + data.message)
  }
}
for (const item of queue.splice(0)) deliver(item)

function step() {
  if (finished) return
  if (index >= count && pending.length === 0) return finish()
  // Collect whatever input is due, then send one bounded move and wait for
  // the worker's ready reply before sending the next one, like the adapter.
  while (index < count && performance.now() >= started + index * 1000 / hz) {
    const t = index / count
    pending.push({ x: Math.round(100 + 1800 * t), y: Math.round(100 + 600 * Math.sin(t * 6)) }); index++
  }
  if (pending.length) {
    const batch = pending.splice(0, 64)
    batchAt.push(performance.now())
    if (route === 'uniform') send({ type: 'move', points: batch })
    else send({ type: 'move', move: { pointerType: 'mouse', samples: batch.map(point => ({
      sample: { clientX: point.x * 2, clientY: point.y * 2, pointerType: 'mouse', pressure: 0.5, pressureAvailable: false },
      points: { local: point, repeated: point, offset: { x: 0, y: 0 } } })) } })
    return
  }
  const wait = index < count ? started + index * 1000 / hz - performance.now() : 0
  if (wait > 0) setTimeout(step, wait); else setTimeout(step, 1)
}
step()

const timeout = setTimeout(() => { console.error('stream bench timed out ' + route); process.exit(2) }, 60000)
await done
clearTimeout(timeout)
lags.sort((a, b) => a - b)
const rank = p => lags.length ? Math.round(lags[Math.min(lags.length - 1, Math.floor(lags.length * p))] * 10) / 10 : null
parentPort.postMessage({ route, inkMode, hz, points: count, patches, acks, patchBytes, firstPatchMs: Math.round(firstPatchAt ?? -1),
  maxInputBatchMs: null, patchLagP50Ms: rank(0.5), patchLagP95Ms: rank(0.95), patchLagMaxMs: rank(1),
  releaseToDoneMs: Math.round(performance.now() - releaseAt), totalMs: Math.round(performance.now() - started),
  changedPixels: words.reduce((sum, value) => sum + (value !== 0 ? 1 : 0), 0),
  after: createHash('sha256').update(words).digest('hex') })
