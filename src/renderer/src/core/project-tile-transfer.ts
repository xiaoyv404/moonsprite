import type { ProjectEncodeWorkerPayload } from './project-format-manifest-types'
import type { SpriteDocument } from '@shared/types-document'
import { snapshotSurfaces } from './recovery-document-snapshot'
import { publishedRaster, tiledContentIdentity } from './raster-storage/surface'
import type { TiledRaster } from './raster-storage/tiled'
import { yieldBrowserTask } from './task-yield'
import type { RuntimeDiagnosticOperation } from './runtime-diagnostics'

export interface TileOwnerManifest {
  slots: number[]
  tiles: Array<{ index: number; id: number; byteLength: number }>
}
export type TileRequest =
  | { kind: 'begin'; id: number; payload: ProjectEncodeWorkerPayload; owners: TileOwnerManifest[] }
  | { kind: 'tiles'; id: number; seq: number; tiles: Array<{ id: number; words: Uint32Array }> }
  | { kind: 'commit' | 'abort'; id: number }
export type TileReply = { kind: 'missing'; ids: number[] } | { kind: 'ack'; seq: number }
export const tileBatchBytes = 1024 * 1024

/** Mutates only compatibility wrappers. Non-tiled assets are structured-cloned
 * by begin; published pixels leave the UI only as individual tile copies. */
export function prepareTileUpload(view: SpriteDocument) {
  const byOwner = new Map<object, TileOwnerManifest>()
  const sources = new Map<number, { version: TiledRaster; index: number; byteLength: number }>()
  snapshotSurfaces(view).forEach((surface, slot) => {
    const version = publishedRaster(surface), key = tiledContentIdentity(surface)
    if (!version || !key) return
    let owner = byOwner.get(key)
    if (!owner) {
      owner = { slots: [], tiles: [...version.tiles()] }; byOwner.set(key, owner)
      for (const t of owner.tiles) sources.set(t.id, { version, index: t.index, byteLength: t.byteLength })
    }
    owner.slots.push(slot)
    surface.pixels = surface.format === 'rgba' ? new Uint8ClampedArray(0) : new Uint32Array(0)
  })
  let missing: number[] | undefined, cursor = 0, seq = 0, awaiting = true, committed = false
  return {
    owners: [...byOwner.values()],
    get committed() { return committed },
    async advance(reply: TileReply, id: number, send: (msg: TileRequest, transfer: Transferable[]) => void, active: () => boolean, diagnostic: RuntimeDiagnosticOperation | null) {
      if (!awaiting || committed) throw new Error('Unexpected tile response')
      awaiting = false
      if (!missing) {
        if (reply.kind !== 'missing' || !Array.isArray(reply.ids) || new Set(reply.ids).size !== reply.ids.length || reply.ids.some(key => !sources.has(key))) throw new Error('Invalid missing tile list')
        missing = reply.ids
      } else if (reply.kind !== 'ack' || reply.seq !== seq) throw new Error('Unexpected tile acknowledgement')
      if (cursor === missing.length) {
        if (!seq) diagnostic?.mark('copy', { domain: 'renderer', timing: 'sync', startTimeMs: performance.now(), durationMs: 0, copiedBytes: 0, uniqueBuffers: 0 })
        committed = true; send({ kind: 'commit', id }, []); return
      }
      await yieldBrowserTask()
      if (!active()) return
      const tiles: Array<{ id: number; words: Uint32Array }> = [], transfer: Transferable[] = []
      const start = performance.now(); let bytes = 0
      do {
        const key = missing[cursor], source = sources.get(key)!
        if (tiles.length && bytes + source.byteLength > tileBatchBytes) break
        const words = source.version.copyTile(source.index)!
        tiles.push({ id: key, words }); transfer.push(words.buffer); bytes += words.byteLength; cursor++
      } while (cursor < missing.length && performance.now() - start < 2)
      diagnostic?.mark('copy', { domain: 'renderer', timing: 'sync', startTimeMs: start, durationMs: performance.now() - start, copiedBytes: bytes, uniqueBuffers: tiles.length, seq: seq + 1 })
      awaiting = true
      send({ kind: 'tiles', id, seq: ++seq, tiles }, transfer)
    }
  }
}
