import type { RgbaLayer } from '@shared/types-layer'
import type { SelectionRect } from '@shared/types-selection'
import type { DocumentSession } from '@/store/workspace-types'
import { processRasterStrokeMove } from './canvas-raster-stroke'
import { createCanvasStrokeBrush } from './canvas-stroke-brush'
import { getLayerStorageOrigin, setLayerStorageOrigin } from '@/core/document-model'
import { unionSelectionRects } from '@/core/document-composite-plan'
import { DEFAULT_BRUSH_DITHER_SETTINGS } from '@/core/gradient-color'
import { beginPixelEdit } from '@/core/history'
import { defaultSymmetryCenter } from '@/core/symmetry'
import { paintBrush } from '@/core/tools-brush'
import { brushEditParent } from '@/core/tools-pixel-edit-state'
import { layerGeometry, type GeneralStrokeStart, type GeneralStrokeMove, type GeneralStrokeReply } from './canvas-general-raster-worker-protocol'

/** The engine owns both the writable canonical brush surface and the last published
 * words. Comparing them also detects tail retractions which no longer exist in the edit. */
// Slices bound the work between two published patches during a coalesced move.
const maxSamplesPerSlice = 64

export class GeneralRasterStrokeEngine {
  readonly layer: RgbaLayer
  readonly drag: GeneralStrokeStart['drag']
  private readonly session: DocumentSession
  readonly mask?: Uint8Array
  private published: Uint32Array
  private geometry: ReturnType<typeof layerGeometry>

  constructor(private start: GeneralStrokeStart, mirror?: Uint8ClampedArray) {
    this.geometry = layerGeometry(start.layer)
    const length = start.layer.width * start.layer.height
    if (mirror && mirror.length !== length * 4) throw Error('Raster mirror geometry changed')
    this.layer = { ...this.geometry, id: start.layer.id, name: '', format: 'rgba', visible: true, locked: false, opacity: 1, blendMode: 'normal',
      pixels: mirror ?? new Uint8ClampedArray(length * 4) }
    setLayerStorageOrigin(this.layer, start.layer.origin)
    this.published = new Uint32Array(this.layer.pixels.buffer).slice()
    this.mask = start.maskLength ? new Uint8Array(start.maskLength) : undefined
    const selection = start.settings.selection && { ...start.settings.selection, mask: this.mask }
    // The renderer port reads only the projected brush settings, active layer and document geometry.
    this.session = { ...start.settings, selection, document: { ...start.document, colorMode: 'rgba', layers: [this.layer], groups: [],
      activeLayerId: this.layer.id, palette: [], paletteOrder: [] } } as unknown as DocumentSession
    this.drag = { ...start.drag, edit: beginPixelEdit(this.layer.id) }
  }

  load(offset: number, words: Uint32Array | Uint8Array, selection: boolean): void {
    if (selection) { if (!this.mask) throw Error('Unexpected selection snapshot'); this.mask.set(words, offset); return }
    new Uint32Array(this.layer.pixels.buffer).set(words, offset)
    this.published.set(words, offset)
  }

  stamp(): IterableIterator<GeneralStrokeReply> {
    const { drag, session, layer } = this, point = drag.path?.[0]
    if (point && !drag.isoGridPointer) {
      const { brushInputs } = createCanvasStrokeBrush(session, this.start.preferences)
      const image = brushInputs.imageBrush
      paintBrush(session.document, layer, drag.edit!, drag.start.x, drag.start.y, point.size!, point.color!, session.brushShape,
        session.selection, brushInputs.texture, session.brushTextureScale, image, session.brushImageSettings,
        brushInputs.fillTextureEnabled && session.proceduralAntialias && image?.id.startsWith('procedural:') ? session.proceduralAntialiasStrength : 0,
        image?.intrinsicSize ? session.brushPaintMode : 'paint', drag.patternOrigin, session.symmetryAxes,
        session.symmetryCenter ?? defaultSymmetryCenter(session.document.width, session.document.height), drag.colorReplacement, point.opacityScale,
        undefined, false, point.gradient, session.view.tileRepeatMode ?? 'off', image ? undefined : session.brushDither ?? DEFAULT_BRUSH_DITHER_SETTINGS,
        point.angle, this.start.preferences.optimizedRotationEnabled, session.tool === 'eraser' ? 'simple' : session.inkMode)
    }
    return this.changes([drag.edit!.dirtyRect])
  }

  *move(move: GeneralStrokeMove): IterableIterator<GeneralStrokeReply> {
    // Paint in bounded slices and publish after each one. A long coalesced move
    // would otherwise hold back every patch until all of its samples finished.
    for (let offset = 0; offset < move.samples.length || offset === 0; offset += maxSamplesPerSlice) {
      const slice = offset === 0 && move.samples.length === 0 ? move : { pointerType: move.pointerType, samples: move.samples.slice(offset, offset + maxSamplesPerSlice) }
      yield* this.moveSlice(slice, offset === 0)
      if (offset + maxSamplesPerSlice >= move.samples.length) break
      // End the publishable batch here so the next slice is painted only after
      // this one has been shown. Without it the sender drains every slice at once.
      yield { type: 'slice' }
    }
  }

  private *moveSlice(move: GeneralStrokeMove, first: boolean): IterableIterator<GeneralStrokeReply> {
    const { drag, session } = this, edit = drag.edit!
    const reversible = session.perfectPixels || (drag.isoAlignedStroke && !drag.isoGridPointer)
    const oldBounds = first ? edit.dirtyRect : undefined
    const prefix = drag.perfectPixelCommittedEdit ?? brushEditParent(edit)
    const prefixBounds = first ? prefix?.dirtyRect : undefined
    if (first && prefix) prefix.dirtyRect = undefined
    if (!reversible) edit.dirtyRect = undefined
    let index = 0
    processRasterStrokeMove({ session, drag, previousPoint: drag.last, pointerType: move.pointerType,
      pointerSamples: move.samples.map(item => item.sample), preferences: this.start.preferences },
      { documentPointsAt: () => move.samples[index++].points },
      { rect() {}, all() {}, requestDraw() {}, strokeSegment() {} })
    const updatedPrefix = drag.perfectPixelCommittedEdit ?? brushEditParent(drag.edit!)
    const bounds = [reversible ? oldBounds : undefined, drag.edit!.dirtyRect, updatedPrefix?.dirtyRect]
    if (first && !reversible && oldBounds) edit.dirtyRect = edit.dirtyRect ? unionSelectionRects(oldBounds, edit.dirtyRect) : oldBounds
    if (first && prefix && prefixBounds) prefix.dirtyRect = prefix.dirtyRect ? unionSelectionRects(prefixBounds, prefix.dirtyRect) : prefixBounds
    yield* this.changes(bounds)
  }

  // Reversible previews may paint and then fully retract. The visible patch
  // journal contains both writes, but that gesture has no final history entry.
  hasFinalChanges(): boolean {
    const tail = this.drag.edit!, prefix = this.drag.perfectPixelCommittedEdit ?? brushEditParent(tail)
    const words = new Uint32Array(this.layer.pixels.buffer)
    for (const edit of prefix ? [prefix, tail] : [tail]) {
      for (const [index, value] of edit.before) {
        if (words[index] !== (prefix?.before.get(index) ?? value)) return true
      }
      const points = edit.points
      if (points) for (let i = 0; i < points.count; i++) {
        const index = points.indices[i]
        if (words[index] !== (prefix?.before.get(index) ?? points.before[i])) return true
      }
    }
    return false
  }

  private *changes(rects: (SelectionRect | undefined | null)[]): IterableIterator<GeneralStrokeReply> {
    const { layer, geometry: old } = this
    if (old.width !== layer.width || old.height !== layer.height || old.offsetX !== layer.offsetX || old.offsetY !== layer.offsetY) {
      const expanded = new Uint32Array(layer.width * layer.height)
      // expandLayerToRect discards a transparent 1×1 placeholder, including
      // hidden RGB and its former offset, when allocating the first real cel.
      if (!(old.width === 1 && old.height === 1 && (this.published[0] >>> 24) === 0)) {
        for (let y = 0; y < old.height; y++) expanded.set(this.published.subarray(y * old.width, (y + 1) * old.width),
          (old.offsetY - layer.offsetY + y) * layer.width + old.offsetX - layer.offsetX)
      }
      this.geometry = layerGeometry(layer)
      this.published = expanded
      yield { type: 'expanded', geometry: this.geometry, origin: getLayerStorageOrigin(layer), pixels: new Uint8ClampedArray(expanded.slice().buffer) }
    }
    const words = new Uint32Array(layer.pixels.buffer)
    const tileSize = 64, columns = Math.ceil(layer.width / tileSize), visited = new Set<number>()
    for (const rect of rects) {
      if (!rect) continue
      const left = Math.max(0, rect.x - layer.offsetX), top = Math.max(0, rect.y - layer.offsetY)
      const right = Math.min(layer.width, rect.x + rect.width - layer.offsetX), bottom = Math.min(layer.height, rect.y + rect.height - layer.offsetY)
      for (let by = Math.floor(top / tileSize); by * tileSize < bottom; by++) for (let bx = Math.floor(left / tileSize); bx * tileSize < right; bx++) {
        const key = by * columns + bx
        if (visited.has(key)) continue
        visited.add(key)
        const indices = [], before = [], after = []
        let minX = Infinity, maxX = -1, minY = Infinity, maxY = -1
        for (let y = by * tileSize; y < Math.min(layer.height, (by + 1) * tileSize); y++) {
          for (let x = bx * tileSize; x < Math.min(layer.width, (bx + 1) * tileSize); x++) {
            const i = y * layer.width + x, value = words[i]
            if (this.published[i] === value) continue
            indices.push(i); before.push(this.published[i]); after.push(value)
            this.published[i] = value
            minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y)
          }
        }
        if (indices.length) yield { type: 'patch', points: { count: indices.length, indices: Uint32Array.from(indices), before: Uint32Array.from(before), after: Uint32Array.from(after) },
          rect: { x: minX + layer.offsetX, y: minY + layer.offsetY, width: maxX - minX + 1, height: maxY - minY + 1 } }
      }
    }
    yield { type: 'ready', last: this.drag.last, moved: this.drag.moved, pathEnd: this.drag.path?.at(-1) }
  }
}
