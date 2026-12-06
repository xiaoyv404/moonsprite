import { encodeProjectWorkerPayload, type ProjectEncodeWorkerPayload } from '@/core/project-format'
import type { ProjectEncodeWorkerResponse } from '@/core/project-format-manifest-types'
import { rehydrateRuntimeRasterDocument } from '@/core/runtime-raster'
import type { TileRequest } from '@/core/project-tile-transfer'
import { ProjectTileCache } from './project-tile-cache'

interface ProjectEncodeWorkerRequest {
  id: number
  payload: ProjectEncodeWorkerPayload
}

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ProjectEncodeWorkerRequest | TileRequest>) => void) | null
  onmessageerror: (() => void) | null
  postMessage: (message: ProjectEncodeWorkerResponse, transfer: Transferable[]) => void
}

const tileCache = new ProjectTileCache()
scope.onmessage = (event): void => {
  if (!event.data || !Number.isSafeInteger(event.data.id)) {
    scope.postMessage({ id: -1, error: 'Project encode worker message could not be decoded' }, [])
    return
  }
  const request = event.data, { id } = request
  try {
    let payload: ProjectEncodeWorkerPayload
    if ('kind' in request) {
      switch (request.kind) {
        case 'begin': scope.postMessage({ id, progress: tileCache.begin(request) }, []); return
        case 'tiles': scope.postMessage({ id, progress: tileCache.receive(request) }, []); return
        case 'abort': tileCache.abort(id); return
        case 'commit': payload = tileCache.commit(id); break
        default: throw new Error('Unknown snapshot request')
      }
    } else payload = request.payload
    const start = payload.diagnosticTiming ? performance.now() : 0
    rehydrateRuntimeRasterDocument(payload.document)
    const rehydrateMs = payload.diagnosticTiming ? performance.now() - start : 0
    const result = encodeProjectWorkerPayload(payload)
    if (result.diagnosticTiming) Object.assign(result.diagnosticTiming, {
      workerTimeOriginMs: performance.timeOrigin, rehydrateStartMs: start, rehydrateMs
    })
    scope.postMessage({ id, result }, [result.data.buffer])
  } catch (error) {
    tileCache.abort(id)
    scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) }, [])
  }
}

scope.onmessageerror = () => {
  scope.postMessage({ id: -1, error: 'Project encode worker message could not be decoded' }, [])
}
