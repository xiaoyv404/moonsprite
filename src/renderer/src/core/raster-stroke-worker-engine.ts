import type { SelectionRect } from '@shared/types-selection'
import { applyInkColor, resolveInkStampColor } from './ink'
import { blendOver, packColor, unpackColor } from './raster'
import { forEachBrushLineStamp } from './brush-line-stamps'
import { symmetricSpanPainter } from './symmetry'
import { brushStampAnchor, solidBrushPreviewRowSpans } from './tools-brush'
import {
  RASTER_STROKE_TILE_BATCH, RASTER_STROKE_TILE_SIZE,
  type RasterStrokeConfig, type RasterStrokePoint, type RasterStrokeTile,
  type RasterStrokeWorkerRequest, type RasterStrokeWorkerResponse
} from './raster-stroke-worker-protocol'

const tileSize = RASTER_STROKE_TILE_SIZE
const wordsPerRow = tileSize / 32
interface CoverageTile extends SelectionRect {
  covered: Uint32Array
  baseline?: Uint32Array
  selectionMask?: Uint8Array
}

/** Every stamp uses the same ink, so a pixel can be resolved exactly once from its baseline. */
function pixelWriter({ color, inkMode, opacityScale, shape, size, angle = 0 }: RasterStrokeConfig): (before: number) => number {
  const stamp = resolveInkStampColor(inkMode, color, 255, opacityScale)
  const coverage = Math.round(255 * opacityScale)
  // Rotated lines use the synchronous mask writer, which skips zero byte coverage.
  if (inkMode === 'simple' && shape === 'line' && size > 1 && Math.abs(angle % 360) >= 0.0001 && coverage === 0) return before => before
  if (inkMode === 'lock-alpha') return before => {
    const result = applyInkColor(inkMode, unpackColor(before), stamp)
    return result ? packColor(result) : before
  }
  if (inkMode === 'simple' && color.a === 0) {
    if (coverage === 255) return () => 0
    return before => ((before & 0xffffff) | (Math.round((before >>> 24) * (1 - coverage / 255)) << 24)) >>> 0
  }
  if (inkMode === 'copy-alpha-color' || stamp.a === 0 || stamp.a === 255) {
    const packed = packColor(stamp)
    return () => packed
  }
  return before => packColor(blendOver(unpackColor(before), stamp))
}

type Command = Generator<RasterStrokeWorkerResponse, void, RasterStrokeWorkerRequest>

class Stroke {
  private readonly tiles = new Map<number, CoverageTile>()
  private readonly columns: number
  private readonly spans: ReturnType<typeof solidBrushPreviewRowSpans>
  private readonly anchor: RasterStrokePoint
  private readonly writePixel: (before: number) => number
  private last?: RasterStrokePoint

  constructor(private readonly config: RasterStrokeConfig) {
    const { width, height, size, opacityScale } = config
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > 0xffffffff ||
      !Number.isSafeInteger(size) || size < 1 || !Number.isFinite(opacityScale) || opacityScale < 0 || opacityScale > 1) {
      throw new RangeError('Invalid raster stroke dimensions or opacity')
    }
    this.columns = Math.ceil(width / tileSize)
    const shape = config.shape ?? 'round'
    const angle = shape === 'round' || size <= 1 ? 0 : config.angle ?? 0
    this.anchor = brushStampAnchor(size, null, angle, shape)
    this.spans = solidBrushPreviewRowSpans(size, shape, angle, config.optimizedRotation)
    this.writePixel = pixelWriter(config)
  }

  private coverSpan(y: number, left: number, right: number, pending: Map<CoverageTile, Uint32Array>): void {
    const { width, height, selection } = this.config
    if (y < 0 || y >= height || selection && (y < selection.y || y >= selection.y + selection.height)) return
    right = Math.min(width - 1, right, selection ? Math.ceil(selection.x + selection.width) - 1 : width - 1)
    for (let x = Math.max(0, left, selection ? Math.ceil(selection.x) : 0); x <= right;) {
      const tileX = Math.floor(x / tileSize), tileY = Math.floor(y / tileSize)
      const key = tileY * this.columns + tileX
      let tile = this.tiles.get(key)
      if (!tile) {
        const originX = tileX * tileSize, originY = tileY * tileSize
        tile = { x: originX, y: originY, width: Math.min(tileSize, width - originX), height: Math.min(tileSize, height - originY),
          covered: new Uint32Array(tileSize * wordsPerRow) }
        this.tiles.set(key, tile)
      }
      // Intersect the span with one 32-pixel word. A retraced stroke only reads coverage.
      const end = Math.min(right, x + 31 - (x & 31))
      const mask = (0xffffffff << (x & 31)) & (0xffffffff >>> (31 - (end & 31)))
      const word = (y - tile.y) * wordsPerRow + ((x - tile.x) >>> 5)
      const fresh = mask & ~tile.covered[word]
      if (fresh) {
        tile.covered[word] |= fresh
        let bits = pending.get(tile)
        if (!bits) { bits = new Uint32Array(tile.covered.length); pending.set(tile, bits) }
        bits[word] |= fresh
      }
      x = end + 1
    }
  }

  private patch(tile: CoverageTile, bits: Uint32Array): Extract<RasterStrokeWorkerResponse, { type: 'patch' }> | null {
    const indices: number[] = [], before: number[] = [], after: number[] = []
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    for (let word = 0; word < bits.length; word++) {
      const localY = Math.floor(word / wordsPerRow)
      for (let mask = bits[word]; mask; mask &= mask - 1) {
        const localX = (word % wordsPerRow) * 32 + 31 - Math.clz32(mask & -mask)
        const offset = localY * tile.width + localX
        if (tile.selectionMask && !tile.selectionMask[offset]) continue
        const original = tile.baseline![offset]
        const result = this.writePixel(original)
        if (result === original) continue
        const x = tile.x + localX, y = tile.y + localY
        indices.push(y * this.config.width + x)
        before.push(original); after.push(result)
        left = Math.min(left, x); top = Math.min(top, y)
        right = Math.max(right, x); bottom = Math.max(bottom, y)
      }
    }
    if (!indices.length) return null
    return { type: 'patch', points: { indices: Uint32Array.from(indices), before: Uint32Array.from(before), after: Uint32Array.from(after), count: indices.length },
      dirtyRect: { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } }
  }

  *paint(points: readonly RasterStrokePoint[]): Command {
    const pending = new Map<CoverageTile, Uint32Array>()
    const { width, height, symmetryAxes, symmetryCenter, size, shape = 'round' } = this.config
    const angle = shape === 'round' || size <= 1 ? 0 : this.config.angle ?? 0
    const coverSpan = symmetricSpanPainter(width, height, symmetryAxes, symmetryCenter, (y, left, right) => this.coverSpan(y, left, right, pending))
    const stamp = (point: RasterStrokePoint) => {
      const left = point.x - this.anchor.x, top = point.y - this.anchor.y
      for (const span of this.spans) if (span.right >= span.left) coverSpan(top + span.y, left + span.left, left + span.right)
    }
    for (const point of points) {
      if (!Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y)) throw new RangeError('Invalid raster stroke point')
      if (this.last?.x === point.x && this.last.y === point.y) continue
      if (this.config.opacityScale > 0 || this.config.inkMode === 'copy-alpha-color') {
        if (!this.last) stamp(point)
        else forEachBrushLineStamp({ from: this.last, to: point, size, shape, color: this.config.color, dynamics: { fromAngle: angle, toAngle: angle } }, stamp)
      }
      this.last = point
    }
    const entries = [...pending.entries()]
    for (let start = 0; start < entries.length; start += RASTER_STROKE_TILE_BATCH) {
      const batch = entries.slice(start, start + RASTER_STROKE_TILE_BATCH)
      const missing = batch.map(([tile]) => tile).filter(tile => !tile.baseline)
      if (missing.length) {
        const rects = missing.map(({ x, y, width, height }) => ({ x, y, width, height }))
        const response = yield { type: 'need-tiles', rects }
        if (response.type !== 'tiles' || response.tiles.length !== missing.length) throw new Error('Missing raster stroke tiles')
        for (const tile of missing) {
          const snapshot: RasterStrokeTile | undefined = response.tiles.find(s => s.x === tile.x && s.y === tile.y)
          if (!snapshot || snapshot.width !== tile.width || snapshot.height !== tile.height || snapshot.pixels.length !== tile.width * tile.height) throw new Error('Invalid raster stroke tile')
          if (this.config.maskedSelection && snapshot.selectionMask?.length !== tile.width * tile.height) throw new Error('Missing raster stroke selection mask')
          tile.selectionMask = snapshot.selectionMask
          tile.baseline = snapshot.pixels
        }
      }
      for (const [tile, bits] of batch) {
        const patch = this.patch(tile, bits)
        if (patch && (yield patch).type !== 'patch-ack') throw new Error('Missing raster stroke patch acknowledgement')
      }
    }
  }
}

/** A dedicated worker has one stroke and at most one command awaiting a reply. */
export function createRasterStrokeWorkerEngine() {
  let stroke: Stroke | undefined, command: Command | undefined
  let closed = false
  return (request: RasterStrokeWorkerRequest): RasterStrokeWorkerResponse | undefined => {
    if (closed) return
    try {
      if (request.type === 'cancel') { closed = true; stroke = command = undefined; return }
      if (command) {
        const next = command.next(request)
        if (!next.done) return next.value
      } else if (request.type === 'begin' && !stroke) {
        stroke = new Stroke(request.config)
        command = stroke.paint([request.point])
        const next = command.next()
        if (!next.done) return next.value
      } else if (request.type === 'move' && stroke) {
        command = stroke.paint(request.points)
        const next = command.next()
        if (!next.done) return next.value
      } else if (request.type === 'finish' && stroke) {
        closed = true; stroke = undefined
        return { type: 'finished' }
      } else throw new Error('Unexpected raster stroke command')
      command = undefined
      return { type: 'ready' }
    } catch (error) {
      closed = true; stroke = command = undefined
      return { type: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }
}
