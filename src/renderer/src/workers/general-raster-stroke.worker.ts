import { GeneralRasterStrokeEngine } from '../components/canvas-general-raster-worker-engine'
import type { GeneralStrokeRequest, GeneralStrokeReply } from '../components/canvas-general-raster-worker-protocol'

let engine: GeneralRasterStrokeEngine | undefined
let mirror: Uint8ClampedArray | undefined
let pending: IterableIterator<GeneralStrokeReply> | undefined
function send(reply: GeneralStrokeReply, transfer: Transferable[] = []) { self.postMessage(reply, { transfer }) }
function publish() {
  const result = pending!.next()
  if (result.done) throw Error('Missing stroke acknowledgement')
  const reply = result.value
  if (reply.type === 'ready') pending = undefined
  const transfer = reply.type === 'expanded' ? [reply.pixels.buffer] : reply.type === 'patch' ? [reply.points.indices.buffer, reply.points.before.buffer, reply.points.after.buffer] : []
  send(reply, transfer as ArrayBuffer[])
}
self.onmessage = ({ data }: MessageEvent<GeneralStrokeRequest>) => {
  try {
    switch (data.type) {
      case 'prepare': engine = new GeneralRasterStrokeEngine(data.start, data.reuse ? mirror : undefined); mirror = undefined; break
      case 'pixels': case 'selection': engine!.load(data.offset, data.words, data.type === 'selection'); break
      case 'start': pending = engine!.stamp(); publish(); break
      case 'move': pending = engine!.move(data.move); publish(); break
      case 'ack': publish(); break
      case 'finish': {
        const unchanged = !engine!.hasFinalChanges()
        mirror = engine!.layer.pixels; engine = undefined; send({ type: 'finished', unchanged }); break
      }
    }
  } catch (error) { send({ type: 'error', message: error instanceof Error ? error.message : String(error) }) }
}
