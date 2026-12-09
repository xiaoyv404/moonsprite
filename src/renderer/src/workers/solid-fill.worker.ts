import type { SolidFillReply, SolidFillRequest, SolidFillResult } from '../core/async-solid-fill'

/** Discover maximal horizontal spans, queuing each span once. */
export function computeSolidFill({ pixels, width, height, x, y, after }: SolidFillRequest): SolidFillResult | null {
  const size = width * height
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
      size > 0xffffffff || pixels.length !== size * 4) throw new RangeError('Invalid solid fill dimensions')
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height) {
    throw new RangeError('Solid fill seed outside raster')
  }
  const view = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength)
  const seed = y * width + x
  const before = view.getUint32(seed * 4, true)
  after = after >>> 0
  if (before === after) return null
  const visited = new Uint8Array(Math.ceil(size / 8))
  const matches = (i: number) => !(visited[i >>> 3] & (1 << (i & 7))) && view.getUint32(i * 4, true) === before
  let runs = new Uint32Array(Math.min(256, size * 2))
  let used = 0
  let minX = x, maxX = x + 1, minY = y, maxY = y + 1
  const enqueue = (i: number): number => {
    const row = Math.floor(i / width)
    const rowStart = row * width
    let left = i, end = i + 1
    while (left > rowStart && matches(left - 1)) left--
    while (end < rowStart + width && matches(end)) end++
    for (let j = left; j < end; j++) visited[j >>> 3] |= 1 << (j & 7)
    if (used === runs.length) {
      const expanded = new Uint32Array(runs.length * 2)
      expanded.set(runs)
      runs = expanded
    }
    runs[used++] = left
    runs[used++] = end - left
    minX = Math.min(minX, left - rowStart)
    maxX = Math.max(maxX, end - rowStart)
    minY = Math.min(minY, row)
    maxY = Math.max(maxY, row + 1)
    return end
  }
  const scan = (start: number, end: number) => {
    for (let i = start; i < end;) i = matches(i) ? enqueue(i) : i + 1
  }
  enqueue(seed)
  for (let p = 0; p < used; p += 2) {
    const left = runs[p], end = left + runs[p + 1]
    if (left >= width) scan(left - width, end - width)
    if (left < size - width) scan(left + width, end + width)
  }
  return { before, after, runs: runs.subarray(0, used), dirtyRect: { x: minX, y: minY, width: maxX - minX, height: maxY - minY } }
}

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<SolidFillRequest>) => void
  postMessage: (value: SolidFillReply, transfer?: Transferable[]) => void
}
if (typeof self !== 'undefined' && typeof document === 'undefined') {
  scope.onmessage = ({ data }) => {
    try {
      const result = computeSolidFill(data)
      scope.postMessage({ result }, result ? [result.runs.buffer] : [])
    } catch (error) {
      scope.postMessage({ error: error instanceof Error ? error.message : String(error) })
    }
  }
}
