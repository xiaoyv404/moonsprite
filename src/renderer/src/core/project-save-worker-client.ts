import type { ProjectEncodeWorkerPayload, ProjectEncodeWorkerResponse, ProjectEncodeWorkerResult } from './project-format-manifest-types'
import { projectDocumentForWorkerTransfer, projectDocumentTransferables } from './project-save-transfer'
import { prepareTileUpload, type TileReply } from './project-tile-transfer'
import { beginRuntimeDiagnosticOperation, measureRuntimeDiagnostic, runtimeDiagnosticsActive, type RuntimeDiagnosticOperation } from './runtime-diagnostics'

let projectEncodeWorker: Worker | null = null

let projectEncodeSequence = 0

const pendingProjectEncodes = new Map<
  number,
  {
    resolve: (result: ProjectEncodeWorkerResult) => void
    reject: (error: Error) => void
    diagnostic: RuntimeDiagnosticOperation | null
    timeout: ReturnType<typeof setTimeout>
    upload?: ReturnType<typeof prepareTileUpload>
  }
>()

const resetProjectEncodeWorker = (error: Error): void => {
  projectEncodeWorker?.terminate()
  projectEncodeWorker = null
  for (const request of pendingProjectEncodes.values()) {
    clearTimeout(request.timeout)
    request.diagnostic?.finish('error', { message: error.message })
    request.reject(error)
  }
  pendingProjectEncodes.clear()
}

const ensureProjectEncodeWorker = (): Worker => {
  if (projectEncodeWorker) return projectEncodeWorker
  const worker = new Worker(new URL('../workers/project-encode.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (event: MessageEvent<ProjectEncodeWorkerResponse>) => {
    if (projectEncodeWorker !== worker) return
    if (!event.data || !Number.isSafeInteger(event.data.id) || event.data.id < 0) {
      resetProjectEncodeWorker(new Error(event.data?.error || 'Project encode worker message could not be decoded'))
      return
    }
    const request = pendingProjectEncodes.get(event.data.id)
    if (!request) return
    const { id, progress } = event.data
    if (progress) {
      const active = () => projectEncodeWorker === worker && pendingProjectEncodes.get(id) === request
      const advance = (reply: TileReply) => {
        if (!request.upload) throw new Error('Unexpected tile progress')
        return request.upload.advance(reply, id, (msg, transfer) => worker.postMessage(msg, transfer), active, request.diagnostic)
      }
      Promise.resolve().then(() => { if (active()) return advance(progress) }).catch(error => {
        if (!active()) return
        try { worker.postMessage({ kind: 'abort', id }) } catch (failure) {
          resetProjectEncodeWorker(new Error(`Project snapshot abort failed: ${failure}`)); return
        }
        pendingProjectEncodes.delete(id); clearTimeout(request.timeout)
        request.diagnostic?.finish('error', { message: String(error) }); request.reject(error)
      })
      return
    }
    if (event.data.result && request.upload && !request.upload.committed) {
      resetProjectEncodeWorker(new Error('Premature project snapshot result')); return
    }
    pendingProjectEncodes.delete(event.data.id)
    clearTimeout(request.timeout)
    if (event.data.result) {
      const timing = event.data.result.diagnosticTiming
      if (timing && request.diagnostic) {
        const { workerTimeOriginMs, ...stages } = timing
        // Convert Worker-relative starts with the two High Resolution Time origins.
        const offset = (workerTimeOriginMs ?? NaN) - performance.timeOrigin
        request.diagnostic.mark('worker-encode', { domain: 'worker', timing: 'sync', ...stages,
          workerToRendererOffsetMs: Number.isFinite(offset) ? offset : null })
      }
      request.diagnostic?.finish('ok', {
        outputBytes: event.data.result.data.byteLength
      })
      request.resolve(event.data.result)
    } else {
      const error = new Error(event.data.error || 'Project encode failed')
      request.diagnostic?.finish('error', { message: error.message })
      request.reject(error)
    }
  }
  worker.onerror = (event) => {
    if (projectEncodeWorker === worker) resetProjectEncodeWorker(new Error(event.message || 'Project encode worker failed'))
  }
  worker.onmessageerror = () => {
    if (projectEncodeWorker === worker) resetProjectEncodeWorker(new Error('Project encode worker message could not be decoded'))
  }
  projectEncodeWorker = worker
  return worker
}

export const encodeProjectInWorker = (payload: ProjectEncodeWorkerPayload, encodeFallback: (payload: ProjectEncodeWorkerPayload) => ProjectEncodeWorkerResult): Promise<ProjectEncodeWorkerResult> => {
  if (typeof Worker === 'undefined') return Promise.resolve().then(() => measureRuntimeDiagnostic('project.encode.fallback', () => encodeFallback(payload), () => ({ saveId: payload.diagnosticSaveId ?? null })))
  return new Promise((resolve, reject) => {
    const id = ++projectEncodeSequence
    const diagnostic = runtimeDiagnosticsActive()
      ? beginRuntimeDiagnosticOperation(
          'project.encode.worker',
          {
            width: payload.document.width,
            height: payload.document.height,
            layers: payload.document.layers.length,
            frames: payload.document.animation?.frames.length ?? 1,
            incremental: payload.incremental,
            saveId: payload.diagnosticSaveId ?? null
          },
          5_000
        )
      : null
    const timeout = setTimeout(() => resetProjectEncodeWorker(new Error('Project encode worker timed out')), 300_000)
    pendingProjectEncodes.set(id, { resolve, reject, diagnostic, timeout })
    try {
      const syncStage = <T>(stage: string, action: () => T, detail?: () => Record<string, number>): T => {
        if (!diagnostic) return action()
        const start = performance.now()
        try {
          return measureRuntimeDiagnostic(`project.snapshot.${stage}`, action, () => ({ saveId: payload.diagnosticSaveId ?? null, ...detail?.() }))
        } finally {
          diagnostic.mark(stage, { domain: 'renderer', timing: 'sync', startTimeMs: start, durationMs: performance.now() - start, ...detail?.() })
        }
      }
      const document = syncStage('prepare', () => projectDocumentForWorkerTransfer(payload.document))
      // Published tiles leave the UI one batch at a time. Copied buffers are the
      // fallback for documents that still hold plain pixel storage.
      const upload = syncStage('tile-manifest', () => prepareTileUpload(document))
      if (upload.owners.length) {
        pendingProjectEncodes.get(id)!.upload = upload
        const worker = syncStage('worker-ready', ensureProjectEncodeWorker)
        syncStage('post-message', () => worker.postMessage({ kind: 'begin', id, owners: upload.owners, payload: { ...payload, document, diagnosticTiming: !!diagnostic } }))
        return
      }
      let copiedBytes = 0, uniqueBuffers = 0
      const transferables = syncStage('copy', () => {
        const buffers = projectDocumentTransferables(document)
        if (diagnostic) {
          uniqueBuffers = buffers.length
          for (const buffer of buffers) if (buffer instanceof ArrayBuffer) copiedBytes += buffer.byteLength
        }
        return buffers
      }, () => ({ copiedBytes, uniqueBuffers }))
      const worker = syncStage('worker-ready', ensureProjectEncodeWorker)
      syncStage('post-message', () => worker.postMessage({ id, payload: { ...payload, document, diagnosticTiming: !!diagnostic } }, transferables))
    } catch (error) {
      pendingProjectEncodes.delete(id)
      clearTimeout(timeout)
      const failure = error instanceof Error ? error : new Error(String(error))
      diagnostic?.finish('error', { message: failure.message })
      reject(failure)
    }
  })
}
