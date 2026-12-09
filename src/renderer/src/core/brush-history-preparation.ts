import type { RasterLayer } from '@shared/types-layer'
import type { CommittedPixelRegionPatch, PixelEdit } from './history'
import { BrushEditMap } from './brush-edit-index'
import { getLayerContentRevision, getLayerStorageOrigin } from './document-model'
import { rasterStorageIdentity, readSurfacePackedRegion } from './runtime-raster'

function eligible(edit: PixelEdit) {
  return edit.before instanceof BrushEditMap && edit.after instanceof BrushEditMap && edit.before.frame === edit.after.frame &&
    !edit.points && !edit.runs && !edit.denseRegion && !edit.layerOffset && edit.before.size >= 256 && edit.dirtyRect !== undefined &&
    edit.dirtyRect.width * edit.dirtyRect.height <= edit.before.size * 3
}

/** Private packed buffers only. A partially prepared patch is never published. */
function* build(layer: RasterLayer, edit: PixelEdit, sliced: boolean): Generator<void, CommittedPixelRegionPatch | null> {
  const { x, y, width, height } = edit.dirtyRect!, left = x - layer.offsetX, top = y - layer.offsetY
  if (left < 0 || top < 0 || left + width > layer.width || top + height > layer.height) return null
  const origin = getLayerStorageOrigin(layer)
  const next = sliced ? new Uint32Array(width * height) : readSurfacePackedRegion(layer, left, top, width, height)
  const old = sliced ? new Uint32Array(width * height) : next.slice()
  if (sliced) {
    const band = Math.max(1, Math.floor(16384 / width))
    for (let row = 0; row < height; row += band) {
      const pixels = readSurfacePackedRegion(layer, left, top + row, width, Math.min(band, height - row))
      next.set(pixels, row * width); old.set(pixels, row * width)
      yield
    }
  }
  let changed = false, contained = true
  yield* (edit.before as BrushEditMap).pairRunBatches(edit.after as BrushEditMap, (index, before, after, offset, length) => {
    while (length) {
      const localX = index % layer.width, px = localX - left, py = Math.floor(index / layer.width) - top
      const count = Math.min(length, layer.width - localX)
      if (px < 0 || py < 0 || px + count > width || py >= height) { contained = false; return }
      const target = py * width + px
      for (let i = 0; i < count; i++) {
        const a = before[offset + i], b = after[offset + i]
        if (a !== b) { changed = true; old[target+i] = a; next[target+i] = b }
      }
      index += count; offset += count; length -= count
    }
  })
  const native = (words: Uint32Array) => layer.format === 'indexed' ? words : new Uint8ClampedArray(words.buffer)
  return changed && contained ? { format: layer.format, x: left + origin.x, y: top + origin.y, width, height, before: native(old), after: native(next) } : null
}

interface Job {
  valid(layer: RasterLayer): boolean
  iterator: ReturnType<typeof build>
  result?: IteratorResult<void, CommittedPixelRegionPatch | null>
  cancel(): void
}
const jobs = new WeakMap<PixelEdit, Job>()

export function cancelBrushPatch(edit: PixelEdit) {
  jobs.get(edit)?.cancel()
  jobs.delete(edit)
}

/** Debounce while drawing continuously. The cap bounds speculative output to
 * 32 MiB. The timer fallback also yields between slices on older WebViews. */
export function scheduleBrushPatch(layer: RasterLayer, edit: PixelEdit, isActive: () => boolean) {
  const previous = jobs.get(edit)
  if (previous?.valid(layer)) return
  cancelBrushPatch(edit)
  if (!eligible(edit) || edit.before.size < 65536 || edit.dirtyRect!.width * edit.dirtyRect!.height > 4 * 1024 * 1024) return
  const before = edit.before as BrushEditMap, after = edit.after as BrushEditMap
  const a = before.revision, b = after.revision, rect = { ...edit.dirtyRect! }
  const { offsetX, offsetY, width, height, format } = layer, origin = getLayerStorageOrigin(layer)
  const storage = rasterStorageIdentity(layer), revision = getLayerContentRevision(layer), frame = edit.frameId
  const valid = (target: RasterLayer) => {
    const r = edit.dirtyRect, o = getLayerStorageOrigin(target)
    return layer === target && edit.frameId === frame && before === edit.before && after === edit.after && before.revision === a && after.revision === b &&
      eligible(edit) && r?.x === rect.x && r.y === rect.y && r.width === rect.width && r.height === rect.height &&
      layer.width === width && layer.height === height && layer.offsetX === offsetX && layer.offsetY === offsetY && layer.format === format &&
      origin.x === o.x && origin.y === o.y && rasterStorageIdentity(layer) === storage && getLayerContentRevision(layer) === revision
  }
  let timer = 0, idle = 0
  const job: Job = { valid, iterator: build(layer, edit, true), cancel() { window.clearTimeout(timer); if (idle) window.cancelIdleCallback?.(idle) } }
  const run = (deadline?: IdleDeadline) => {
    if (jobs.get(edit) !== job) return
    if (!isActive() || !valid(layer)) { cancelBrushPatch(edit); return }
    const end = performance.now() + 3
    while (performance.now() < end && (!deadline || deadline.timeRemaining() >= 1)) {
      job.result = job.iterator.next()
      if (job.result.done) return
    }
    queue()
  }
  const queue = () => {
    if (typeof window.requestIdleCallback === 'function') idle = window.requestIdleCallback(run)
    else timer = window.setTimeout(run, 16)
  }
  jobs.set(edit, job)
  timer = window.setTimeout(queue, 32)
}

export function finishBrushPatch(layer: RasterLayer, edit: PixelEdit) {
  const job = jobs.get(edit)
  cancelBrushPatch(edit)
  if (!eligible(edit)) return null
  const reusable = job?.result && job.valid(layer) ? job : undefined
  const iterator = reusable?.iterator ?? build(layer, edit, false)
  let result = reusable?.result ?? iterator.next()
  while (!result.done) result = iterator.next()
  return result.value
}
