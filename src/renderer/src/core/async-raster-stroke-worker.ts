/** A completed stroke releases its worker for the next command on the same
 * document. Cancellation and failures discard the worker and its queued work. */
interface DocumentWorker {
  worker: Worker
  cancel?: () => void
  idleTimer?: ReturnType<typeof setTimeout>
}
const workers = new Map<string, DocumentWorker>()
const idleMilliseconds = 30_000
let sequence = 0

function destroy(documentId: string, entry: DocumentWorker): void {
  if (workers.get(documentId) !== entry) return
  workers.delete(documentId)
  clearTimeout(entry.idleTimer)
  entry.worker.onmessage = entry.worker.onerror = entry.worker.onmessageerror = null
  entry.worker.terminate()
}

// Install idle callbacks outside the lease scope to release the finished gesture,
// including its layer, selection mask and history callback, while the worker rests.
function idle(documentId: string, entry: DocumentWorker): void {
  const expire = () => { if (!entry.cancel) destroy(documentId, entry) }
  entry.worker.onmessage = null
  entry.worker.onerror = entry.worker.onmessageerror = expire
  entry.idleTimer = setTimeout(expire, idleMilliseconds)
}

export function disposeRasterStrokeWorker(documentId: string): void {
  const entry = workers.get(documentId)
  if (entry?.cancel) entry.cancel()
  else if (entry) destroy(documentId, entry)
}

export function acquireRasterStrokeWorker(documentId: string, cancel: () => void) {
  let entry = workers.get(documentId)
  if (entry?.cancel) throw new Error('Another raster stroke is active on this document')
  if (!entry) {
    entry = { worker: new Worker(new URL('../workers/raster-stroke.worker.ts', import.meta.url), { type: 'module', name: 'moonsprite-raster-stroke' }) }
    workers.set(documentId, entry)
  }
  clearTimeout(entry.idleTimer)
  entry.cancel = cancel
  const leased = entry
  return {
    worker: leased.worker,
    strokeId: ++sequence,
    release(reusable: boolean): void {
      if (leased.cancel !== cancel) return
      leased.cancel = undefined
      if (!reusable) { destroy(documentId, leased); return }
      idle(documentId, leased)
    }
  }
}
