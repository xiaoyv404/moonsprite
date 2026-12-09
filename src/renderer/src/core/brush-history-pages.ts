/** The first 256 words are packed pixels; the last eight are occupancy bits. */
export interface BrushPagePair { id: number; before: Uint32Array; after: Uint32Array }
export interface CompactBrushPage { id: number; runs: Uint32Array }
export type BrushHistoryPage = BrushPagePair | CompactBrushPage

export function visitBrushPage(page: BrushHistoryPage, visit: (offset: number, length: number, before: number, after: number) => void) {
  if ('runs' in page) {
    for (let i = 0; i < page.runs.length; i += 4) visit(page.runs[i], page.runs[i+1], page.runs[i+2], page.runs[i+3])
    return
  }
  let start = 0, end = 0, a = 0, b = 0
  for (let word = 0; word < 8; word++) {
    let bits = page.before[256 + word] & page.after[256 + word]
    while (bits) {
      const i = 32 * word + 31 - Math.clz32(bits & -bits)
      bits &= bits - 1
      const prev = page.before[i], next = page.after[i]
      if (prev === next) continue
      if (i !== end || prev !== a || next !== b) {
        if (end > start) visit(start, end-start, a, b)
        start = i; a = prev; b = next
      }
      end = i+1
    }
  }
  if (end > start) visit(start, end-start, a, b)
}

export function compactBrushPage(page: BrushPagePair): CompactBrushPage | null {
  const words: number[] = []
  visitBrushPage(page, (start, length, a, b) => words.push(start, length, a, b))
  return words.length * 4 < page.before.byteLength + page.after.byteLength ? { id: page.id, runs: Uint32Array.from(words) } : null
}
