// @vitest-environment node
import { MessageChannel } from 'node:worker_threads'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { unzipSync, zipSync } from 'fflate'
import { createDocument, createLayerMask, markLayerContentChanged, setLayerStorageOrigin } from './document-model'
import { decodeProject, encodeProject, encodeProjectAsync, encodeProjectSaveAsync, registerProjectSaveBaseline } from './project-format'
import type { ProjectEncodeWorkerPayload, ProjectEncodeWorkerResponse } from './project-format-manifest-types'
import { projectDocumentForWorkerTransfer, projectDocumentTransferables } from './project-save-transfer'
import { captureRecoveryDocument } from './recovery-document-snapshot'
import { initializeBlankTiledSurface, publishedRaster } from './raster-storage/surface'
import { tileBatchBytes, type TileRequest } from './project-tile-transfer'
import { withPackedRasterPointEdit } from './raster-packed-edit'
import { readSurfacePackedRegion } from './runtime-raster'
import { assignRasterStorage, installRuntimeRaster, readSurfacePackedLocal, surfacePixelsMaterialized } from './runtime-raster'
import { encodePng } from './png-encode'
import { configureRuntimeDiagnostics, setRuntimeDiagnosticCollection, type RuntimeDiagnosticEvent } from './runtime-diagnostics'


/** Paint-store fixture: one tiled owner shared by the layer and its cels. */
const withTiledStorage = (doc: ReturnType<typeof createDocument>): void => {
  const layer = doc.layers[0]
  initializeBlankTiledSurface(layer)
  for (const cel of doc.animation?.cels ?? []) if (cel.surface) assignRasterStorage(cel.surface, layer)
}

type Request = { id: number; payload: ProjectEncodeWorkerPayload }
let workerHandler: (event: MessageEvent<Request | TileRequest>) => void
type WireEvent = { kind: string; seq?: number; ids?: number[]; bytes?: number; surfaceBytes?: number }
let trace: WireEvent[] | undefined
let instance: TransportWorker

// Actual structured-clone message transport and the production worker handler.
// No browser Worker scheduling or WebView2 memory accounting is simulated here.
class TransportWorker {
  readonly channel = new MessageChannel()
  onmessage: ((event: MessageEvent<ProjectEncodeWorkerResponse>) => void) | null = null
  onerror: ((event: { message: string }) => void) | null = null
  onmessageerror: (() => void) | null = null
  received: Request | null = null
  failNextPost = false

  constructor() {
    instance = this
    this.channel.port2.on('message', (request: Request | TileRequest) => {
      if ('payload' in request) this.received = request
      workerHandler({ data: request } as MessageEvent<Request | TileRequest>)
    })
    this.channel.port1.on('message', (data: ProjectEncodeWorkerResponse) => {
      trace?.push(data.progress ?? { kind: data.error ? 'error' : 'result' })
      this.onmessage?.({ data } as MessageEvent<ProjectEncodeWorkerResponse>)
    })
  }

  postMessage(request: Request | TileRequest, transfer: ArrayBuffer[] = []): void {
    if (this.failNextPost) {
      this.failNextPost = false
      throw new Error('test transport failure')
    }
    if (trace && 'kind' in request) {
      if (request.kind === 'tiles') {
        expect(transfer).toEqual(request.tiles.map(t => t.words.buffer))
        trace.push({ kind: 'tiles', seq: request.seq, ids: request.tiles.map(t => t.id), bytes: transfer.reduce((n, b) => n + b.byteLength, 0) })
      } else if (request.kind === 'begin') {
        const d = request.payload.document
        trace.push({ kind: 'begin', surfaceBytes: d.layers[0].pixels.byteLength + d.animation!.cels[0].surface!.pixels.byteLength })
      } else trace.push({ kind: request.kind })
    }
    this.channel.port1.postMessage(request, transfer)
  }

  terminate(): void {
    this.channel.port1.close()
    this.channel.port2.close()
  }
}

beforeAll(async () => {
  vi.stubGlobal('Worker', TransportWorker)
  vi.stubGlobal('onmessage', null)
  vi.stubGlobal('postMessage', (response: ProjectEncodeWorkerResponse, transfer: ArrayBuffer[]) => {
    instance.channel.port2.postMessage(response, transfer)
  })
  await import('../workers/project-encode.worker')
  workerHandler = globalThis.onmessage as unknown as typeof workerHandler
})

afterAll(() => {
  instance?.onerror?.({ message: 'test cleanup' })
  vi.unstubAllGlobals()
})

const sparseDocument = (format: 'rgba' | 'indexed') => {
  const document = createDocument('sparse worker save', 128, 128, format)
  const layer = document.layers[0]
  const surface = document.animation!.cels[0].surface!
  const data = new Uint8Array(64 * 64 * 4)
  data.set(format === 'rgba' ? [11, 22, 33, 255] : [1, 0, 0, 0])
  installRuntimeRaster(layer, {
    kind: 'sparse-tiles-v1', format, width: 128, height: 128, tileSize: 64,
    data, tileOffsets: new Int32Array([1, 0, 0, 0])
  })
  assignRasterStorage(surface, layer)
  return document
}

describe('project save worker transport', () => {
  it.each(['rgba', 'indexed'] as const)('uploads only the modified %s tile on the second recovery and independently decodes both archives', async format => {
    {
      // 65 populated tiles force multiple ACKs even on a fast machine. The
      // last tile has a partial row, so its upload must not contain padding.
      const width = 4097, height = 64, doc = createDocument('incremental recovery', width, height, format), layer = doc.layers[0]
      withTiledStorage(doc)
      const expected = new Uint32Array(width * height), ink = format === 'rgba' ? 0xff3355aa : 1
      withPackedRasterPointEdit(layer, edit => {
        for (let x = 0; x < width; x += 64) edit.write(x, expected[x] = ink)
      })
      const save = async (ids: number[]) => {
        trace = []
        const archive = await encodeProjectAsync(captureRecoveryDocument(doc)!, { includePreview: false })
        const batches = trace.filter(e => e.kind === 'tiles')
        expect(trace[0]).toEqual({ kind: 'begin', surfaceBytes: 0 })
        expect(trace[1]).toEqual({ kind: 'missing', ids })
        expect(batches.flatMap(e => e.ids)).toEqual(ids)
        expect(trace.map(e => [e.kind, e.seq])).toEqual([['begin', undefined], ['missing', undefined], ...batches.flatMap((_, i) => [['tiles', i + 1], ['ack', i + 1]]), ['commit', undefined], ['result', undefined]])
        for (const batch of batches) expect(batch.bytes!).toBeLessThanOrEqual(tileBatchBytes)
        return { archive, bytes: batches.reduce((n, b) => n + b.bytes!, 0), batches: batches.length }
      }
      const firstWords = expected.slice(), firstIds = [...publishedRaster(layer)!.tiles()].map(t => t.id)
      expect(firstIds).toHaveLength(65)
      const first = await save(firstIds)
      expect(first.bytes).toBe(1048832); expect(first.batches).toBeGreaterThan(1)
      withPackedRasterPointEdit(layer, edit => edit.write(width - 1, expected[width - 1] = format === 'rgba' ? 0xff123456 : 2))
      const changed = [...publishedRaster(layer)!.tiles()].filter(t => !firstIds.includes(t.id))
      expect(changed.map(t => t.index)).toEqual([64])
      const second = await save([changed[0].id])
      expect(second.bytes).toBe(256); expect(second.batches).toBe(1)
      for (const [file, words] of [[first.archive, firstWords], [second.archive, expected]] as const) {
        const restored = decodeProject(file)
        for (const surface of [restored.layers[0], restored.animation!.cels[0].surface!]) {
          expect(Buffer.from(readSurfacePackedRegion(surface, 0, 0, width, height).buffer).equals(Buffer.from(words.buffer))).toBe(true)
        }
      }
    }
    trace = undefined
  })
  it('reports actual transfer bytes and separate worker timings when diagnostics are enabled', async () => {
    const events: RuntimeDiagnosticEvent[] = []
    setRuntimeDiagnosticCollection(true)
    configureRuntimeDiagnostics(batch => { events.push(...batch) })
    try {
      const document = sparseDocument('rgba')
      const expected = projectDocumentTransferables(projectDocumentForWorkerTransfer(document))
        .reduce<number>((sum, buffer) => sum + (buffer as ArrayBuffer).byteLength, 0)
      await encodeProjectAsync(document, { includePreview: false, diagnosticSaveId: 'test-save' })
      const start = events.find(event => event.name === 'project.encode.worker' && event.kind === 'operation-start')
      expect(start?.detail.saveId).toBe('test-save')
      const stages = events.filter(event => event.kind === 'operation-stage' && event.detail.operationId === start?.detail.operationId)
      expect(stages.find(event => event.detail.stage === 'copy')?.detail).toMatchObject({ copiedBytes: expected, domain: 'renderer', timing: 'sync' })
      expect(stages.find(event => event.detail.stage === 'worker-encode')?.detail).toMatchObject({ domain: 'worker', resourcesMs: expect.any(Number), zipMs: expect.any(Number), rehydrateMs: expect.any(Number), rehydrateStartMs: expect.any(Number), resourcesStartMs: expect.any(Number), zipStartMs: expect.any(Number), workerToRendererOffsetMs: expect.any(Number) })
      expect(surfacePixelsMaterialized(document.layers[0])).toBe(false)
      setRuntimeDiagnosticCollection(false)
      events.length = 0
      await encodeProjectAsync(document, { includePreview: false })
      expect(events).toHaveLength(0)
      expect(instance.received?.payload.diagnosticTiming).toBe(false)
    } finally {
      configureRuntimeDiagnostics(null)
      setRuntimeDiagnosticCollection(true)
    }
  })

  it('rejects a null worker request without an uncaught exception and permits a fresh save', async () => {
    const responses: ProjectEncodeWorkerResponse[] = []
    const original = globalThis.postMessage
    vi.stubGlobal('postMessage', (response: ProjectEncodeWorkerResponse) => responses.push(response))
    try {
      expect(() => workerHandler({ data: null } as unknown as MessageEvent<Request>)).not.toThrow()
      expect(responses[0]?.error).toMatch(/message/i)
    } finally { vi.stubGlobal('postMessage', original) }
    const restored = decodeProject(await encodeProjectAsync(sparseDocument('rgba'), { includePreview: false }))
    expect(readSurfacePackedLocal(restored.layers[0], 0, 0)).toBe(0xff21160b)
  })

  it('encodes captured mixed storage without demoting live tiles or reading newer mask bytes', async () => {
    {
      const doc = createDocument('mixed recovery', 65, 65, 'rgba'), layer = doc.layers[0], t = doc.animation!
      withTiledStorage(doc)
      const mask = createLayerMask(layer.id, 65, 65)
      mask.pixels.set([31, 31, 31, 255], (65 * 65 - 1) * 4)
      t.layerMasks = [{ layerId: layer.id, frameId: t.activeFrameId, mask }]
      setLayerStorageOrigin(layer, { x: -3, y: 4 })
      const version = publishedRaster(layer), snapshot = captureRecoveryDocument(doc)!
      expect(version).toBeTruthy(); expect(publishedRaster(snapshot.layers[0])).toBe(version)
      mask.pixels.fill(0); setLayerStorageOrigin(layer, { x: 0, y: 0 })
      const loaded = decodeProject(await encodeProjectAsync(snapshot, { includePreview: false }))
      expect(instance.received?.payload.layerStorageOrigins).toContainEqual([layer.id, { x: -3, y: 4 }])
      expect(readSurfacePackedLocal(loaded.animation!.layerMasks![0].mask, 64, 64)).toBe(0xff1f1f1f)
      expect(publishedRaster(layer)).toBe(version)
    }
  })

  it.each(['null response', 'messageerror'])('rejects pending saves on %s and replaces the worker', async failure => {
    const saving = encodeProjectAsync(sparseDocument('rgba'), { includePreview: false })
    const rejected = expect(saving).rejects.toThrow(/message/i)
    const failedWorker = instance
    if (failure === 'null response') failedWorker.onmessage?.({ data: null } as unknown as MessageEvent<ProjectEncodeWorkerResponse>)
    else failedWorker.onmessageerror?.()
    await rejected
    const next = encodeProjectAsync(sparseDocument('rgba'), { includePreview: false })
    expect(instance).not.toBe(failedWorker)
    // A delayed error from the terminated instance must not abort this save.
    failedWorker.onerror?.({ message: 'late worker failure' })
    expect(readSurfacePackedLocal(decodeProject(await next).layers[0], 0, 0)).toBe(0xff21160b)
  })

  it('captures dense edits when posted, without detaching the live buffers', async () => {
    const document = createDocument('save snapshot', 2, 1, 'rgba')
    const layer = document.layers[0]
    layer.pixels.set([11, 22, 33, 255])
    const saving = encodeProjectAsync(document, { includePreview: false })
    layer.pixels[0] = 99
    const restored = decodeProject(await saving)
    expect(readSurfacePackedLocal(restored.layers[0], 0, 0)).toBe(0xff21160b)
    expect(layer.pixels[0]).toBe(99)
    expect(layer.pixels.byteLength).toBe(8)
  })

  it('keeps a log-sized 4200x2400 sparse layer compact across repeated saves', async () => {
    const document = sparseDocument('rgba')
    document.width = 4200
    document.height = 2400
    const layer = document.layers[0], surface = document.animation!.cels[0].surface!
    for (const target of [layer, surface]) { target.width = 4200; target.height = 2400 }
    const data = new Uint8Array(64 * 64 * 4)
    data.set([11, 22, 33, 255])
    const tileOffsets = new Int32Array(Math.ceil(4200 / 64) * Math.ceil(2400 / 64))
    tileOffsets[0] = 1
    installRuntimeRaster(layer, { kind: 'sparse-tiles-v1', format: 'rgba', width: 4200, height: 2400, tileSize: 64, data, tileOffsets })
    assignRasterStorage(surface, layer)
    for (let save = 0; save < 3; save++) {
      const archive = await encodeProjectAsync(document, { includePreview: false })
      expect(surfacePixelsMaterialized(layer)).toBe(false)
      expect(surfacePixelsMaterialized(surface)).toBe(false)
      const sent = instance.received!.payload.document.layers[0]
      expect(surfacePixelsMaterialized(sent)).toBe(false)
      expect(sent.runtimeRaster!.data.byteLength + sent.runtimeRaster!.tileOffsets.byteLength).toBe(26416)
      expect(readSurfacePackedLocal(decodeProject(archive).layers[0], 0, 0)).toBe(0xff21160b)
    }
  })

  it.each(['rgba', 'indexed'] as const)('saves sparse %s layers and shared cels without expanding the source', async format => {
    const document = sparseDocument(format)
    const layer = document.layers[0]
    const surface = document.animation!.cels[0].surface!
    const descriptor = Object.getOwnPropertyDescriptor(layer, 'pixels')!
    const progress: number[] = []
    const archive = await encodeProjectAsync(document, { includePreview: false, onProgress: value => progress.push(value) })
    expect(surfacePixelsMaterialized(layer)).toBe(false)
    expect(surfacePixelsMaterialized(surface)).toBe(false)
    expect(Object.getOwnPropertyDescriptor(layer, 'pixels')!.get === descriptor.get).toBe(true)
    const sent = instance.received!.payload.document
    expect(sent.layers[0].runtimeRaster === sent.animation!.cels[0].surface!.runtimeRaster).toBe(true)
    expect(surfacePixelsMaterialized(sent.layers[0])).toBe(false)
    expect(sent.layers[0].runtimeRaster!.data.byteLength).toBe(64 * 64 * 4)
    const restored = decodeProject(archive)
    expect(readSurfacePackedLocal(restored.layers[0], 0, 0)).toBe(format === 'rgba' ? 0xff21160b : 1)
    expect(readSurfacePackedLocal(restored.layers[0], 127, 127)).toBe(0)
    expect(progress).toEqual([0, 0.05, 1])
    expect(layer.pixels.buffer.byteLength).toBe(128 * 128 * 4)
  })

  it('keeps sparse animation masks compact during worker transfer', () => {
    const document = sparseDocument('rgba')
    const mask = createLayerMask(document.layers[0].id, 128, 128)
    const data = new Uint8Array(64 * 64 * 4)
    data.set([11, 22, 33, 255])
    installRuntimeRaster(mask, {
      kind: 'sparse-tiles-v1', format: 'rgba', width: 128, height: 128, tileSize: 64,
      data, tileOffsets: new Int32Array([1, 0, 0, 0])
    })
    document.animation!.layerMasks = [{ layerId: document.layers[0].id, frameId: document.animation!.activeFrameId, mask }]
    const payload = projectDocumentForWorkerTransfer(document)
    const transferables = projectDocumentTransferables(payload)
    expect(surfacePixelsMaterialized(mask)).toBe(false)
    const sentMask = payload.animation!.layerMasks![0].mask
    expect(sentMask.runtimeRaster!.data.byteLength).toBe(64 * 64 * 4)
    expect(sentMask.pixels.byteLength).toBe(4)
    expect(transferables).toContain(sentMask.runtimeRaster!.data.buffer)
  })

  it.each(['cel', 'group'] as const)('keeps a sparse %s mask lazy through save and baseline registration, then saves its edit', async owner => {
    const document = sparseDocument('rgba'), layer = document.layers[0], timeline = document.animation!
    const groupId = 'masked-group', frameId = timeline.activeFrameId
    document.groups = [{ id: groupId, name: 'Group', visible: true, locked: false, opacity: 1, blendMode: 'normal', parentGroupId: null }]
    layer.groupId = groupId
    const mask = createLayerMask(owner === 'cel' ? layer.id : groupId, 128, 128, owner)
    const data = new Uint8Array(64 * 64 * 4)
    data.set([31, 31, 31, 255])
    installRuntimeRaster(mask, { kind: 'sparse-tiles-v1', format: 'rgba', width: 128, height: 128, tileSize: 64, data, tileOffsets: new Int32Array([1, 0, 0, 0]) })
    if (owner === 'cel') timeline.layerMasks = [{ layerId: layer.id, frameId, mask }]
    else timeline.groupMasks = [{ groupId, frameId, mask }]
    const archive = await encodeProjectAsync(document, { includePreview: false })
    const original = unzipSync(archive), path = `masks/${mask.id}.rgba`
    expect(original[path].slice(0, 4)).toEqual(data.slice(0, 4))
    expect(surfacePixelsMaterialized(mask)).toBe(false)
    expect(registerProjectSaveBaseline(document, 'baseline.moonsprite', archive)).toBe(true)
    expect(surfacePixelsMaterialized(mask)).toBe(false)
    const unchanged = await encodeProjectSaveAsync(document, { includePreview: false })
    expect(unchanged.reusableEntries.some(entry => entry.path === path)).toBe(true)
    expect(surfacePixelsMaterialized(mask)).toBe(false)
    markLayerContentChanged(mask)
    mask.pixels.set([95, 95, 95, 255])
    const edited = await encodeProjectSaveAsync(document, { includePreview: false })
    const files = unzipSync(edited.data)
    for (const entry of edited.reusableEntries) files[entry.path] = original[entry.path]
    delete files['.moonsprite-save-plan.json']
    const restored = decodeProject(zipSync(files)).animation!
    const restoredMask = (owner === 'cel' ? restored.layerMasks : restored.groupMasks)![0].mask
    expect(Array.from(restoredMask.pixels.slice(0, 4))).toEqual([95, 95, 95, 255])
  })

  it('preserves edits to materialized shared pixels instead of restoring stale tiles', async () => {
    const document = sparseDocument('rgba')
    document.layers[0].pixels[0] = 99
    const restored = decodeProject(await encodeProjectAsync(document, { includePreview: false }))
    expect(readSurfacePackedLocal(restored.layers[0], 0, 0)).toBe(0xff211663)
    const sent = instance.received!.payload.document
    expect(sent.layers[0].runtimeRaster).toBeUndefined()
    expect(sent.layers[0].pixels === sent.animation!.cels[0].surface!.pixels).toBe(true)
    expect(document.layers[0].pixels[0]).toBe(99)
  })

  it('preserves inactive animation cels, offsets and preview while leaving the source sparse', async () => {
    const document = sparseDocument('rgba')
    const layer = document.layers[0]
    layer.offsetX = -2
    layer.offsetY = 3
    setLayerStorageOrigin(layer, { x: -2, y: 3 })
    const timeline = document.animation!
    timeline.frames.push({ id: 'second', duration: 180 })
    timeline.cels.push({ id: 'second-cel', layerId: layer.id, frameId: 'second', surface: {
      format: 'rgba', width: 1, height: 1, offsetX: 7, offsetY: 8,
      pixels: new Uint8ClampedArray([77, 88, 99, 255])
    } })
    const archive = await encodeProjectAsync(document)
    expect(surfacePixelsMaterialized(layer)).toBe(false)
    expect(Object.keys(unzipSync(archive)).some(path => path.includes('preview'))).toBe(true)
    const restored = decodeProject(archive)
    expect(restored.layers[0].offsetX).toBe(-2)
    expect(restored.layers[0].offsetY).toBe(3)
    expect(restored.animation!.frames[1].duration).toBe(180)
    const other = restored.animation!.cels.find(cel => cel.frameId === 'second')!
    expect(other.surface!.offsetX).toBe(7)
    expect(readSurfacePackedLocal(other.surface!, 0, 0)).toBe(0xff63584d)
  })

  it('reuses unchanged sparse resources and saves subsequent edits in incremental archives', async () => {
    const document = sparseDocument('rgba')
    const baseline = encodeProject(document, { includePreview: false })
    expect(registerProjectSaveBaseline(document, 'C:/test/sparse.moonsprite', baseline)).toBe(true)
    const unchanged = await encodeProjectSaveAsync(document, { includePreview: false })
    expect(unchanged.reusableEntries.length).toBeGreaterThan(0)
    expect(surfacePixelsMaterialized(document.layers[0])).toBe(false)
    document.layers[0].pixels[0] = 55
    markLayerContentChanged(document.layers[0])
    const changed = await encodeProjectSaveAsync(document, { includePreview: false })
    const files = unzipSync(changed.data)
    const original = unzipSync(baseline)
    for (const entry of changed.reusableEntries) files[entry.path] = original[entry.path]
    delete files['.moonsprite-save-plan.json']
    const restored = decodeProject(zipSync(files))
    expect(readSurfacePackedLocal(restored.layers[0], 0, 0)).toBe(0xff211637)
  })

  it('round-trips recording bytes and recovers after a failed post without changing the source accessors', async () => {
    const document = sparseDocument('rgba')
    const bytes = encodePng(new Uint8ClampedArray([11, 22, 33, 255]), 1, 1, true).bytes
    document.timelapse = { enabled: true, quality: 'medium', fps: 12, speed: 8, snapshots: [
      { id: 'recording', capturedAt: 1, elapsedMs: 1, width: 1, height: 1, data: bytes }
    ] }
    instance.failNextPost = true
    await expect(encodeProjectAsync(document)).rejects.toThrow('test transport failure')
    expect(surfacePixelsMaterialized(document.layers[0])).toBe(false)
    const restored = decodeProject(await encodeProjectAsync(document, { includePreview: false }))
    expect(Array.from(restored.timelapse!.snapshots[0].data)).toEqual(Array.from(bytes))
    expect(surfacePixelsMaterialized(document.layers[0])).toBe(false)
  })

  it('propagates worker encoding errors and can save the next request', async () => {
    const invalid = sparseDocument('rgba')
    // Structured clone accepts BigInt, but the archive JSON encoder must reject it.
    invalid.name = 1n as unknown as string
    await expect(encodeProjectAsync(invalid, { includePreview: false })).rejects.toThrow()
    expect(surfacePixelsMaterialized(invalid.layers[0])).toBe(false)
    const restored = decodeProject(await encodeProjectAsync(sparseDocument('rgba'), { includePreview: false }))
    expect(readSurfacePackedLocal(restored.layers[0], 0, 0)).toBe(0xff21160b)
  })
})
