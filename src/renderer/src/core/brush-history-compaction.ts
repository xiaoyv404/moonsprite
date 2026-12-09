import type { BrushHistoryPage, BrushPagePair, CompactBrushPage } from './brush-history-pages'

// One background worker, one ~68 KiB message in flight. A dropped history
// entry never stays alive just because it was queued for compaction.
const queue: { pages: WeakRef<BrushHistoryPage[]>; offset: number }[] = []
let busy = false
let worker: Worker | undefined

export function queueBrushCompaction(pages: BrushHistoryPage[]) {
  if (typeof Worker === 'undefined' || typeof WeakRef === 'undefined') return
  queue.push({ pages: new WeakRef(pages), offset: 0 })
  if (!busy) { busy = true; setTimeout(send, 0) }
}

function stop() { worker?.terminate(); worker = undefined; busy = false }
function send() {
  while (queue.length) {
    const task = queue[0], pages = task.pages.deref()
    if (!pages || task.offset >= pages.length) { queue.shift(); continue }
    const start = task.offset, batch = pages.slice(start, start + 32) as BrushPagePair[]
    task.offset += batch.length
    let timer: ReturnType<typeof setTimeout> | undefined
    const failure = () => {
      clearTimeout(timer); queue.length = 0; stop()
      console.warn('Brush history compaction unavailable; retaining replayable pixel pages')
    }
    try {
      worker ??= new Worker(new URL('../workers/brush-history.worker.ts', import.meta.url), { type: 'module' })
      worker.onerror = failure; worker.onmessageerror = failure
      worker.onmessage = ({ data }: MessageEvent<(CompactBrushPage | null)[]>) => {
        clearTimeout(timer)
        for (let i = 0; i < data.length; i++) if (data[i]) pages[start+i] = data[i]!
        send()
      }
      timer = setTimeout(failure, 10000)
      // Clone only this bounded batch; never detach buffers used for undo.
      worker.postMessage(batch)
    } catch { failure() }
    return
  }
  stop()
}
