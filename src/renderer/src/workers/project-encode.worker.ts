import { encodeProjectWorkerPayload, type ProjectEncodeWorkerPayload } from '@/core/project-format'
import type { ProjectEncodeWorkerResponse } from '@/core/project-format-manifest-types'
import { rehydrateRuntimeRasterDocument } from '@/core/runtime-raster'

interface ProjectEncodeWorkerRequest {
  id: number
  payload: ProjectEncodeWorkerPayload
}

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ProjectEncodeWorkerRequest>) => void) | null
  onmessageerror: (() => void) | null
  postMessage: (message: ProjectEncodeWorkerResponse, transfer: Transferable[]) => void
}

scope.onmessage = (event): void => {
  if (!event.data || !Number.isSafeInteger(event.data.id)) {
    scope.postMessage({ id: -1, error: 'Project encode worker message could not be decoded' }, [])
    return
  }
  const { id, payload } = event.data
  try {
    const start = payload.diagnosticTiming ? performance.now() : 0
    rehydrateRuntimeRasterDocument(payload.document)
    const rehydrateMs = payload.diagnosticTiming ? performance.now() - start : 0
    const result = encodeProjectWorkerPayload(payload)
    if (result.diagnosticTiming) Object.assign(result.diagnosticTiming, {
      workerTimeOriginMs: performance.timeOrigin, rehydrateStartMs: start, rehydrateMs
    })
    scope.postMessage({ id, result }, [result.data.buffer])
  } catch (error) {
    scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) }, [])
  }
}

scope.onmessageerror = () => {
  scope.postMessage({ id: -1, error: 'Project encode worker message could not be decoded' }, [])
}
