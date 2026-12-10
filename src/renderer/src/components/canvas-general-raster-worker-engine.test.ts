import { afterEach, expect, it } from 'vitest'
import { createDocument, getLayerStorageOrigin, setLayerStorageOrigin } from '@/core/document-model'
import { beginPixelEdit } from '@/core/history'
import { createImageBrushFromRgba } from '@/core/brushes'
import { loadEditorPreferences } from '@/core/file-preferences'
import { patchBrushDynamicsMapping } from '@/core/pressure'
import { publishRasterStrokePatch, replayRasterStrokePatches } from '@/core/raster-stroke-patches'
import { readSurfacePackedRegion } from '@/core/runtime-raster'
import { beginBrushSpeedTracking, type CanvasDragState } from '@/core/canvas-input'
import { defaultSymmetryCenter } from '@/core/symmetry'
import { paintBrush } from '@/core/tools-brush'
import { useWorkspace } from '@/store/workspace'
import { GeneralRasterStrokeEngine } from './canvas-general-raster-worker-engine'
import { generalRasterSettings, layerGeometry, type GeneralStrokeReply } from './canvas-general-raster-worker-protocol'
import { processRasterStrokeMove } from './canvas-raster-stroke'

afterEach(() => useWorkspace.setState({ sessions: [], activeId: null }))
it.each(['image', 'pressure-speed', 'perfect', 'iso-aligned', 'iso-grid', 'tile-repeat', 'expanding-perfect', 'expanding-iso', 'empty-cel', 'selected-image', 'eraser-replace', 'eraser', 'dither-symmetry', 'retracted-iso'])('matches live synchronous pixels and reversible history for %s', mode => {
  const doc = createDocument('general parity', 192, 96, 'rgba'), layer = doc.layers[0]
  if (layer.format !== 'rgba') throw Error('Expected RGBA')
  const expand = mode.startsWith('expanding')
  if (expand) Object.assign(layer, { width: 6, height: 5, offsetX: 8, offsetY: 8, pixels: new Uint8ClampedArray(6 * 5 * 4) })
  for (let i = 0; i < layer.width * layer.height; i++) if (i % 5 === 0) layer.pixels.set([15, 92, 186, 182], i * 4)
  if (mode === 'empty-cel') Object.assign(layer, { width: 1, height: 1, offsetX: 188, offsetY: 90, pixels: new Uint8ClampedArray(4) })
  const initial = readSurfacePackedRegion(layer, -layer.offsetX, -layer.offsetY, doc.width, doc.height)
  const host = { ...layer, pixels: layer.pixels.slice() }, hostEdit = beginPixelEdit(layer.id)
  useWorkspace.getState().addSession(doc)
  const session = useWorkspace.getState().sessions[0], preferences = loadEditorPreferences()
  const iso = mode.includes('iso'), grid = mode === 'iso-grid'
  session.tool = mode.startsWith('eraser') ? 'eraser' : 'pencil'; session.brushSize = 4; session.brushShape = 'square'; session.brushAngle = 0; session.brushOpacity = 100
  session.view.isoViewEnabled = iso; preferences.isoView.snapToGrid = grid
  session.brushImage = mode.includes('image') ? createImageBrushFromRgba('colored', 'colored', 2, 2,
    new Uint8ClampedArray([200, 12, 5, 230, 25, 200, 1, 40, 13, 15, 220, 255, 0, 0, 0, 0])) : null
  session.perfectPixels = mode.includes('perfect'); session.view.tileRepeatMode = mode === 'tile-repeat' ? 'both' : 'off'
  if (mode === 'pressure-speed') {
    session.brushDynamics = patchBrushDynamicsMapping(session.brushDynamics, 'size', { sensor: 'pressure', outputMin: 25, outputMax: 100 })
    session.brushDynamics = patchBrushDynamicsMapping(session.brushDynamics, 'strength', { sensor: 'speed', outputMin: 10, outputMax: 100 })
  }
  if (mode === 'selected-image') session.selection = { x: 2, y: 3, width: 90, height: 50, mask: Uint8Array.from({ length: 4500 }, (_, i) => i % 3 ? 1 : 0) }
  if (mode === 'retracted-iso') session.selection = { x: 28, y: 17, width: 6, height: 6 }
  if (mode === 'dither-symmetry') { session.brushDither.enabled = true; session.symmetryAxes.horizontal = true }
  const point = { x: 10, y: 10 }, color = { r: 201, g: 5, b: 54, a: mode === 'eraser' ? 0 : 170 }
  const replacement = mode === 'eraser-replace' ? { source: { r: 15, g: 92, b: 186, a: 182 }, target: color } : undefined
  const drag: CanvasDragState = { kind: 'draw', start: point, last: point, tileRepeatPoint: point, edit: beginPixelEdit(layer.id), color, colorReplacement: replacement,
    path: grid ? [] : [{ ...point, color, angle: 0, size: 4, opacityScale: 1 }], patternOrigin: point,
    isoAlignedStroke: iso ? 'pencil' : undefined, isoGridPointer: grid ? point : undefined,
    isoAlignedRawAnchor: iso && !grid ? point : undefined, isoAlignedRawEndpoint: iso && !grid ? point : undefined,
    brushSpeed: beginBrushSpeedTracking({ clientX: 300, clientY: 400, timeStamp: 100 }) }
  const engine = new GeneralRasterStrokeEngine(structuredClone({ document: doc, settings: generalRasterSettings(session), layer: { ...layerGeometry(layer), id: layer.id, origin: getLayerStorageOrigin(layer) },
    drag, preferences, maskLength: session.selection?.mask?.length ?? 0 }))
  if (session.selection?.mask) engine.load(0, session.selection.mask, true)
  engine.load(0, readSurfacePackedRegion(layer, 0, 0, layer.width, layer.height), false)
  const publish = (batch: Iterable<GeneralStrokeReply>) => {
    for (const data of batch) {
      if (data.type === 'expanded') { Object.assign(host, data.geometry, { pixels: data.pixels }); setLayerStorageOrigin(host, data.origin) }
      if (data.type === 'patch') publishRasterStrokePatch(doc, host, hostEdit, data.points, data.rect)
    }
    expect(layerGeometry(host)).toEqual(layerGeometry(layer)); expect(getLayerStorageOrigin(host)).toEqual(getLayerStorageOrigin(layer))
    expect(Buffer.compare(Buffer.from(host.pixels), Buffer.from(layer.pixels))).toBe(0)
  }
  if (!grid) paintBrush(doc, layer, drag.edit!, 10, 10, 4, color, session.brushShape, session.selection, 'solid', session.brushTextureScale, session.brushImage,
    session.brushImageSettings, 0, session.brushImage ? session.brushPaintMode : 'paint', point, session.symmetryAxes,
    session.symmetryCenter ?? defaultSymmetryCenter(doc.width, doc.height), replacement, 1, undefined, false, undefined, session.view.tileRepeatMode, session.brushImage ? undefined : session.brushDither,
    0, preferences.optimizedRotationEnabled, session.tool === 'eraser' ? 'simple' : session.inkMode)
  publish(engine.stamp())
  let time = 100
  const moves = mode === 'retracted-iso' ? [[[50,30]], [[10,10]]] : [[[11,10],[11,11]], [[12,11],[34,22]], [[28,25],[50,17]], [[142,82],[146,82]], [[mode === 'tile-repeat' ? 201 : 9, 8]]]
  for (const batch of moves) {
    const samples = batch.map(([x,y]) => ({ sample: { clientX: x * 3 + 270, clientY: y * 2 + 380, pointerType: 'pen', timeStamp: time += 14, pressureAvailable: true, pressure: (time % 90) / 100 },
      points: { local: { x: x % doc.width, y }, repeated: { x, y }, offset: { x: x - x % doc.width, y: 0 } } }))
    let i = 0
    processRasterStrokeMove({ session, drag, pointerType: 'pen', previousPoint: drag.last, pointerSamples: samples.map(p => p.sample), preferences },
      { documentPointsAt: () => samples[i++].points }, { all() {}, rect() {}, requestDraw() {}, strokeSegment() {} })
    publish(engine.move({ pointerType: 'pen', samples }))
  }
  expect(engine.hasFinalChanges()).toBe(mode !== 'retracted-iso')
  const painted = host.pixels.slice()
  expect(hostEdit.strokePatches?.count).toBeGreaterThan(0)
  replayRasterStrokePatches(host, hostEdit.strokePatches!, 'before', getLayerStorageOrigin(host))
  expect(readSurfacePackedRegion(host, -host.offsetX, -host.offsetY, doc.width, doc.height)).toEqual(initial)
  replayRasterStrokePatches(host, hostEdit.strokePatches!, 'after', getLayerStorageOrigin(host))
  expect(host.pixels).toEqual(painted)
})
