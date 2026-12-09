import type { RasterFormat } from '@shared/types-raster'

const tileSize = 64, pageSize = 256
let nextVersion = 0
const version = () => {
  if (nextVersion === Number.MAX_SAFE_INTEGER) throw new RangeError('Raster version exhausted')
  return ++nextVersion
}
interface Tile { id: number; pixels: Uint32Array }
type Page = Map<number, Tile>
type Directory = Map<number, Page>
export interface TileMutation {
  read(x: number, y: number): number
  write(x: number, y: number, packed: number): void
  fillRow(x: number, y: number, count: number, packed: number): void
  copyRow(x: number, y: number, source: Uint32Array, offset: number, count: number): void
}

/** Immutable publication. Keeping the object keeps the exact version; no mutable
 * tile data, page or draft is exported. Both formats store raw 32-bit words. */
export class TiledRaster {
  readonly id = version()
  readonly tileSize = tileSize
  readonly #pages: Directory
  private constructor(readonly width: number, readonly height: number, readonly format: RasterFormat, pages: Directory) {
    this.#pages = pages
    Object.freeze(this)
  }
  static empty(width: number, height: number, format: RasterFormat): TiledRaster {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || !Number.isSafeInteger(width * height)) throw new RangeError('Invalid raster dimensions')
    return new TiledRaster(width, height, format, new Map())
  }
  /** Consume private tile buffers from the file decoder, never live document views. */
  static takeDecodedTiles(width: number, height: number, format: RasterFormat, tiles: Array<[number, Uint32Array]>): TiledRaster {
    const builder = this.decodedTileBuilder(width, height, format)
    for (const [slot, pixels] of tiles) builder.add(slot, pixels)
    return builder.finish()
  }
  static decodedTileBuilder(width: number, height: number, format: RasterFormat) {
    const pages: Directory = new Map()
    let sealed = false
    return {
      add(slot: number, pixels: Uint32Array) {
        if (sealed) throw new Error('Tile builder has been published')
        const key = Math.floor(slot / pageSize), page = pages.get(key) ?? new Map<number, Tile>()
        page.set(slot, { id: version(), pixels }); pages.set(key, page)
      },
      finish() {
        sealed = true
        return new TiledRaster(width, height, format, pages)
      }
    }
  }
  #index(x: number, y: number) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= this.width || y < 0 || y >= this.height) throw new RangeError('Pixel outside raster')
    return Math.floor(y / tileSize) * Math.ceil(this.width / tileSize) + Math.floor(x / tileSize)
  }
  #tile(i: number) { return this.#pages.get(Math.floor(i / pageSize))?.get(i) }
  #stride(x: number) { return Math.min(tileSize, this.width - (x - x % tileSize)) }
  read(x: number, y: number): number {
    return this.#tile(this.#index(x, y))?.pixels[(y % tileSize) * this.#stride(x) + x % tileSize] ?? 0
  }
  *tiles() {
    for (const page of this.#pages.values()) for (const [index, tile] of page) yield { index, id: tile.id, byteLength: tile.pixels.byteLength }
  }
  /** The only bytes leaving storage are independently transferable copies. */
  copyTile(index: number): Uint32Array | undefined { return this.#tile(index)?.pixels.slice() }

  /** Reports whether one stored tile holds a word the predicate accepts.
   * Visibility scans never copy or expose the private tile buffers. */
  tileHasWord(index: number, accept: (word: number) => boolean): boolean {
    const tile = this.#tile(index)
    return Boolean(tile?.pixels.some(accept))
  }

  hasVisiblePixels(opaqueIds?: ReadonlySet<number>): boolean {
    const visible = this.format === 'rgba' ? (value: number) => (value >>> 24) !== 0
      : (value: number) => opaqueIds ? opaqueIds.has(value) : value !== 0
    for (const page of this.#pages.values()) for (const tile of page.values()) if (tile.pixels.some(visible)) return true
    return false
  }

  visibleBounds(opaqueIds?: ReadonlySet<number>) {
    let left = this.width, top = this.height, right = -1, bottom = -1
    const columns = Math.ceil(this.width / tileSize)
    for (const page of this.#pages.values()) for (const [slot, tile] of page) {
      const x = slot % columns * tileSize, y = Math.floor(slot / columns) * tileSize, stride = this.#stride(x)
      for (let i = 0; i < tile.pixels.length; i++) {
        const word = tile.pixels[i]
        if (this.format === 'rgba' ? !(word >>> 24) : !(opaqueIds ? opaqueIds.has(word) : word !== 0)) continue
        const px = x + i % stride, py = y + Math.floor(i / stride)
        left = Math.min(left, px); right = Math.max(right, px); top = Math.min(top, py); bottom = Math.max(bottom, py)
      }
    }
    return right < left ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
  }

  /** Returns owned words, zero padding the portion outside the surface. */
  readRegion(x: number, y: number, width: number, height: number): Uint32Array {
    const pixels = new Uint32Array(width * height), left = Math.max(0, x), right = Math.min(this.width, x + width)
    for (let row = Math.max(0, y); row < Math.min(this.height, y + height); row++) {
      for (let col = left; col < right;) {
        const stride = this.#stride(col), count = Math.min(right - col, stride - col % tileSize)
        const tile = this.#tile(this.#index(col, row))
        const from = (row % tileSize) * stride + col % tileSize
        if (tile) pixels.set(tile.pixels.subarray(from, from + count), (row - y) * width + col - x)
        col += count
      }
    }
    return pixels
  }

  edit(action: (mutation: TileMutation) => void) {
    const drafts = new Map<number, Uint32Array>()
    let open = true
    const check = () => { if (!open) throw new Error('Raster mutation closed') }
    const writeRow = (x: number, y: number, count: number, value: number, source?: Uint32Array, offset = 0) => {
      check(); this.#index(x, y)
      if (!Number.isInteger(count) || count < 0 || count > this.width - x) throw new RangeError('Run outside row')
      if (source && (!Number.isInteger(offset) || offset < 0 || count > source.length - offset)) throw new RangeError('Patch outside source')
      value >>>= 0
      while (count > 0) {
        const i = this.#index(x, y), width = this.#stride(x), n = Math.min(count, width - x % tileSize)
        const from = (y % tileSize) * width + x % tileSize
        let draft = drafts.get(i)
        if (!draft) {
          const original = this.#tile(i)?.pixels
          let j = 0
          while (j < n && (original?.[from + j] ?? 0) === (source ? source[offset + j] : value)) j++
          if (j < n) {
            draft = original?.slice() ?? new Uint32Array(width * Math.min(tileSize, this.height - (y - y % tileSize)))
            drafts.set(i, draft)
          }
        }
        if (draft && source) draft.set(source.subarray(offset, offset + n), from)
        else draft?.fill(value, from, from + n)
        x += n; offset += n; count -= n
      }
    }
    try {
      const result: unknown = action({
        read: (x, y) => { check(); return drafts.get(this.#index(x,y))?.[(y % tileSize) * this.#stride(x) + x % tileSize] ?? this.read(x,y) },
        write: (x, y, value) => writeRow(x, y, 1, value), fillRow: writeRow,
        copyRow: (x, y, source, offset, count) => writeRow(x, y, count, 0, source, offset)
      })
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') throw new Error('Raster mutations must be synchronous')
    } finally { open = false }

    let pages: Directory | undefined
    const changedPages = new Map<number, Page>()
    const changedIndices: number[] = []
    for (const [i, pixels] of drafts) {
      const previous = this.#tile(i)?.pixels
      let changed = false, nonzero = false
      for (let p = 0; p < pixels.length && !(changed && nonzero); p++) {
        changed ||= pixels[p] !== (previous?.[p] ?? 0)
        nonzero ||= pixels[p] !== 0
      }
      if (!changed) continue
      pages ??= new Map(this.#pages)
      const key = Math.floor(i / pageSize)
      let page = changedPages.get(key)
      if (!page) { page = new Map(this.#pages.get(key)); changedPages.set(key, page) }
      if (nonzero) page.set(i, { id: version(), pixels })
      else page.delete(i)
      changedIndices.push(i)
    }
    for (const [key, page] of changedPages) {
      if (page.size) pages!.set(key, page)
      else pages!.delete(key)
    }
    return { storage: pages ? new TiledRaster(this.width, this.height, this.format, pages) : this, changedIndices,
      draftTiles: drafts.size, draftBytes: Array.from(drafts.values()).reduce((n, pixels) => n + pixels.byteLength, 0) }
  }
}
