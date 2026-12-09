import type { SpriteDocument } from '@shared/types-document'
import type { RasterLayer } from '@shared/types-layer'
import type { BrushPagePair } from './brush-history-pages'

/** Fixed coordinate frame spanning the initial bitmap and all reachable canvas
 * pixels. Only touched pixels are stored, even for an off-canvas layer. */
export class BrushEditIndex {
  private readonly stride: number
  private readonly left: number
  private readonly top: number
  private width = 0
  private x = 0
  private y = 0

  constructor(document: SpriteDocument, layer: RasterLayer) {
    this.left = Math.min(0, layer.offsetX)
    this.top = Math.min(0, layer.offsetY)
    this.stride = Math.max(document.width, layer.offsetX + layer.width) - this.left
    this.update(layer)
  }

  update(layer: RasterLayer): void {
    this.width = layer.width
    this.x = layer.offsetX - this.left
    this.y = layer.offsetY - this.top
  }

  key(index: number): number { return (this.y + Math.floor(index / this.width)) * this.stride + this.x + index % this.width }
  index(key: number): number { return (Math.floor(key / this.stride) - this.y) * this.width + key % this.stride - this.x }
  storageFrame(origin: { x: number; y: number }) { return { stride: this.stride, x: origin.x - this.x, y: origin.y - this.y } }
}

/** PixelEdit callers still see current local indices (including on iteration
 * for commit/cancel); growing storage only updates the frame. */
export class BrushEditMap extends Map<number, number> {
  // Most brush writes are short horizontal spans. Cache a small page instead
  // of hashing each individual pixel. Keep Map insertion order for callers.
  private pages = new Map<number, Uint32Array>()
  private last = -1
  private page?: Uint32Array
  private order: number[] = []
  private deleted = 0
  private sealed?: WeakSet<Uint32Array>
  private witness = -1
  private lookup(key: number, create = false) {
    const id = Math.floor(key / 256)
    if (id !== this.last) { this.page = this.pages.get(id); this.last = id }
    if (create && this.page && this.sealed?.has(this.page)) { this.page = this.page.slice(); this.pages.set(id, this.page) }
    if (!this.page && create) { this.page = new Uint32Array(264); this.pages.set(id, this.page) }
    return this.page
  }
  private value(key: number) {
    const p = this.lookup(key), i = key & 255
    return p && (p[256 + (i >> 5)] & (1 << (i & 31))) ? p[i] : undefined
  }
  constructor(readonly frame: BrushEditIndex, source: Map<number, number>) {
    super()
    for (const [index, value] of source) this.set(index, value)
  }
  override get size() { return this.order.length - this.deleted }
  override get(index: number) { return this.value(this.frame.key(index)) }
  override has(index: number) { return this.get(index) !== undefined }
  override set(index: number, value: number) {
    const key = this.frame.key(index), p = this.lookup(key, true)!, i = key & 255
    const word = 256 + (i >> 5), mask = 1 << (i & 31)
    if (!(p[word] & mask)) { this.order.push(key); p[word] |= mask }
    p[i] = value
    this.witness = key
    return this
  }
  override delete(index: number) {
    const key = this.frame.key(index)
    if (this.value(key) === undefined) return false
    const i = key & 255
    this.lookup(key, true)![256 + (i >> 5)] &= ~(1 << (i & 31))
    this.order[this.order.indexOf(key)] = -1; this.deleted++
    return true
  }
  override clear() { this.pages.clear(); this.last = -1; this.page = undefined; this.order = []; this.deleted = 0 }
  override *entries(): MapIterator<[number, number]> {
    for (const key of this.order) if (key >= 0) yield [this.frame.index(key), this.value(key)!]
  }
  override *keys(): MapIterator<number> { for (const key of this.order) if (key >= 0) yield this.frame.index(key) }
  override *values(): MapIterator<number> { for (const key of this.order) if (key >= 0) yield this.value(key)! }
  override [Symbol.iterator]() { return this.entries() }
  /** Capture page references, not insertion-order arrays. A later write to
   * either live map detaches just that page. Only admit a proven net change. */
  sealPairs(after: BrushEditMap): BrushPagePair[] | null {
    const key = after.witness, a = this.value(key), b = after.value(key)
    if (this.frame !== after.frame || a === undefined || b === undefined || a === b || this.pages.size * 2144 > this.size * 24) return null
    const pairs: BrushPagePair[] = []
    this.sealed ??= new WeakSet(); after.sealed ??= new WeakSet()
    for (const [id, before] of this.pages) {
      const next = after.pages.get(id)
      if (!next) continue
      this.sealed.add(before); after.sealed.add(next)
      pairs.push({ id, before, after: next })
    }
    return pairs
  }
  /** Runs of recorded pixels in spatial order. Translate the first index once
   * per run rather than translating each pixel twice at commit. */
  visitPairRuns(after: BrushEditMap, visit: (index: number, before: Uint32Array, next: Uint32Array, offset: number, length: number) => void) {
    for (const [id, beforePage] of this.pages) {
      const afterPage = after.pages.get(id)
      for (let word = 0; word < 8; word++) {
        // Missing after values mean no net change.
        let bits = beforePage[256 + word] & (afterPage?.[256 + word] ?? 0)
        while (bits) {
          const start = 31 - Math.clz32(bits & -bits), zeros = ~(bits >>> start)
          const length = zeros === 0 ? 32 : 31 - Math.clz32(zeros & -zeros)
          const offset = word * 32 + start
          visit(this.frame.index(id * 256 + offset), beforePage, afterPage!, offset, length)
          bits = start + length === 32 ? 0 : bits & (-1 << (start + length))
        }
      }
    }
  }
  override forEach(callback: (value: number, key: number, map: Map<number, number>) => void, thisArg?: unknown) {
    for (const key of this.order) if (key >= 0) callback.call(thisArg, this.value(key)!, this.frame.index(key), this)
  }
}
