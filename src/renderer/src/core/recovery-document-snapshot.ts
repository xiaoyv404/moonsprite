import type { SpriteDocument } from '@shared/types-document'
import type { AnimationCelSurface } from '@shared/types-animation'
import { getLayerStorageOrigin, setLayerStorageOrigin } from './document-model'
import { projectDocumentForWorkerTransfer } from './project-save-transfer'
import { assignTiledStorage, publishedRaster, tiledContentIdentity } from './raster-storage/surface'
import { rehydrateRuntimeRasterDocument } from './runtime-raster'

const recoverySnapshots = new WeakSet<SpriteDocument>()
export const isRecoverySnapshot = (doc: SpriteDocument): boolean => recoverySnapshots.has(doc)
export const snapshotSurfaces = (doc: SpriteDocument): AnimationCelSurface[] => [
  ...doc.layers,
  ...(doc.animation?.cels.flatMap(cel => cel.surface ? [cel.surface] : []) ?? []),
  ...(doc.animation?.layerMasks?.map(entry => entry.mask) ?? []),
  ...(doc.animation?.groupMasks?.map(entry => entry.mask) ?? [])
]

/** Called only at queue execution. No live surface or metadata may be read
 * after yielding. Legacy-only documents keep their existing transfer path. */
export function captureRecoveryDocument(source: SpriteDocument): SpriteDocument | null {
  const live = snapshotSurfaces(source)
  if (!live.some(surface => publishedRaster(surface))) return null
  const view = projectDocumentForWorkerTransfer(source)
  const slots = snapshotSurfaces(view)
  // Remove tiled accessors from the temporary wrappers, not the document.
  // structuredClone then owns all mutable metadata and residual legacy data
  // (including shared buffers/subviews) without touching published pixels.
  for (let i = 0; i < slots.length; i++) {
    if (publishedRaster(live[i])) slots[i].pixels = slots[i].format === 'rgba' ? new Uint8ClampedArray(0) : new Uint32Array(0)
  }
  const snapshot = structuredClone(view)
  const captured = snapshotSurfaces(snapshot), owners = new Map<object, AnimationCelSurface>()
  for (let i = 0; i < live.length; i++) {
    const identity = tiledContentIdentity(live[i])
    if (!identity) continue
    const first = owners.get(identity)
    // Fork once per logical owner. Materializing a snapshot during encoding
    // must never demote a live owner, or collapse two ordinary copies into aliases.
    assignTiledStorage(captured[i], first ?? live[i], !first)
    if (!first) owners.set(identity, captured[i])
  }
  snapshot.layers.forEach((layer, i) => setLayerStorageOrigin(layer, getLayerStorageOrigin(source.layers[i])))
  rehydrateRuntimeRasterDocument(snapshot)
  recoverySnapshots.add(snapshot)
  return snapshot
}
