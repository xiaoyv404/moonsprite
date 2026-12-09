import { createRasterStrokeWorkerEngine } from '../core/raster-stroke-worker-engine'
import type { RasterStrokeWorkerCommand, RasterStrokeWorkerReply } from '../core/raster-stroke-worker-protocol'

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<RasterStrokeWorkerCommand>) => void
  postMessage: (value: RasterStrokeWorkerReply, transfer: Transferable[]) => void
}
let active: { id: number; handle: ReturnType<typeof createRasterStrokeWorkerEngine> } | undefined
scope.onmessage = ({ data: { strokeId, request } }) => {
  if (request.type === 'begin' && !active) active = { id: strokeId, handle: createRasterStrokeWorkerEngine() }
  if (!active || active.id !== strokeId) return
  const response = active.handle(request)
  if (request.type === 'cancel' || response?.type === 'finished' || response?.type === 'error') active = undefined
  if (!response) return
  const transfers = response.type === 'patch' ? [response.points.indices.buffer, response.points.before.buffer, response.points.after.buffer] : []
  scope.postMessage({ strokeId, response }, transfers)
}
