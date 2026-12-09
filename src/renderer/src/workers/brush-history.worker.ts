import { compactBrushPage, type BrushPagePair } from '../core/brush-history-pages'

const scope = globalThis as unknown as { onmessage: (e: MessageEvent<BrushPagePair[]>) => void; postMessage(data: unknown, transfer: Transferable[]): void }
scope.onmessage = ({ data }) => {
  const result = data.map(compactBrushPage)
  scope.postMessage(result, result.flatMap(p => p ? [p.runs.buffer as ArrayBuffer] : []))
}
