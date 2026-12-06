import type { ProjectEncodeWorkerPayload } from '@/core/project-format-manifest-types'
import type { RuntimeRasterTiles } from '@shared/types-raster'
import { snapshotSurfaces } from '@/core/recovery-document-snapshot'
import { tileBatchBytes, type TileReply, type TileRequest } from '@/core/project-tile-transfer'

type Begin = Extract<TileRequest, { kind: 'begin' }>
interface Job { begin: Begin; missing: Map<number, number>; pinned: Map<number, Uint32Array>; seq: number }

/** Worker-local LRU. Jobs retain their own references until commit/abort,
 * even if concurrent uploads evict an entry from the reuse cache. */
export class ProjectTileCache {
  private readonly cache = new Map<number, Uint32Array>()
  private readonly jobs = new Map<number, Job>()
  private bytes = 0
  constructor(private readonly budget = 64 * 1024 * 1024) {}
  abort(id: number) { this.jobs.delete(id) }
  begin(begin: Begin): TileReply {
    if (this.jobs.has(begin.id)) throw new Error('Duplicate snapshot')
    const slots = snapshotSurfaces(begin.payload.document), seenSlots = new Set<number>()
    const sizes = new Map<number, number>()
    for (const owner of begin.owners) {
      const surface = slots[owner.slots[0]]
      if (!surface) throw new Error('Missing snapshot surface')
      for (const i of owner.slots) {
        const s = slots[i]
        if (!s || seenSlots.has(i) || s.format !== surface.format || s.width !== surface.width || s.height !== surface.height) throw new Error('Invalid snapshot alias')
        seenSlots.add(i)
      }
      const columns = Math.ceil(surface.width / 64), count = columns * Math.ceil(surface.height / 64), indices = new Set<number>()
      for (const t of owner.tiles) {
        const width = Math.min(64, surface.width - (t.index % columns) * 64), height = Math.min(64, surface.height - Math.floor(t.index / columns) * 64)
        if (!Number.isSafeInteger(t.id) || t.id < 1 || !Number.isSafeInteger(t.index) || t.index < 0 || t.index >= count || indices.has(t.index) || t.byteLength !== width * height * 4 || (sizes.has(t.id) && sizes.get(t.id) !== t.byteLength)) throw new Error('Invalid snapshot tile')
        indices.add(t.index); sizes.set(t.id, t.byteLength)
      }
    }
    const pinned = new Map<number, Uint32Array>()
    for (const [key, size] of sizes) {
      const words = this.cache.get(key)
      if (!words) continue
      if (words.byteLength !== size) throw new Error('Cached tile size mismatch')
      this.cache.delete(key); this.cache.set(key, words); pinned.set(key, words); sizes.delete(key)
    }
    this.jobs.set(begin.id, { begin, missing: sizes, pinned, seq: 0 })
    return { kind: 'missing', ids: [...sizes.keys()] }
  }
  receive(batch: Extract<TileRequest, { kind: 'tiles' }>): TileReply {
    const job = this.jobs.get(batch.id)
    if (!job || batch.seq !== job.seq + 1 || !batch.tiles.length) throw new Error('Unexpected snapshot tile batch')
    let bytes = 0
    for (const { id, words } of batch.tiles) {
      bytes += words.byteLength
      if (Object.prototype.toString.call(words) !== '[object Uint32Array]' || job.missing.get(id) !== words.byteLength || bytes > tileBatchBytes) throw new Error('Invalid snapshot tile bytes')
      job.missing.delete(id); job.pinned.set(id, words)
      if (!this.cache.has(id)) { this.cache.set(id, words); this.bytes += words.byteLength }
      while (this.bytes > this.budget) {
        const key = this.cache.keys().next().value!
        this.bytes -= this.cache.get(key)!.byteLength; this.cache.delete(key)
      }
    }
    return { kind: 'ack', seq: ++job.seq }
  }
  commit(id: number): ProjectEncodeWorkerPayload {
    const job = this.jobs.get(id); this.jobs.delete(id)
    if (!job || job.missing.size) throw new Error('Incomplete snapshot')
    const { payload, owners } = job.begin, surfaces = snapshotSurfaces(payload.document)
    for (const owner of owners) {
      const { width, height, format } = surfaces[owner.slots[0]]
      const data = new Uint8Array(owner.tiles.reduce((n, t) => n + t.byteLength, 0))
      const runtime: RuntimeRasterTiles = { kind: 'sparse-tiles-v1', width, height, format, tileSize: 64, tileOffsets: new Int32Array(Math.ceil(width / 64) * Math.ceil(height / 64)), data }
      let offset = 0
      for (const tile of owner.tiles) {
        const words = job.pinned.get(tile.id)!
        runtime.tileOffsets[tile.index] = offset + 1; data.set(new Uint8Array(words.buffer, words.byteOffset, words.byteLength), offset); offset += words.byteLength
      }
      for (const slot of owner.slots) surfaces[slot].runtimeRaster = runtime
    }
    return payload
  }
}
