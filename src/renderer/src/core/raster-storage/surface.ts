import type { AnimationCelSurface } from '@shared/types-animation'
import { TiledRaster, type TileMutation } from './tiled'

// One owner per logical piece of editable content. Separate copies may start
// at the same publication, so publication identity alone is not alias identity.
type Pixels = AnimationCelSurface['pixels']
interface Owner { identity: object; version: TiledRaster | null; legacy?: Pixels; editing: boolean }
const owners = new WeakMap<AnimationCelSurface, Owner>()
const fork = (version: TiledRaster): Owner => ({ identity: {}, version, editing: false })

export const publishedRaster = (surface: AnimationCelSurface) => owners.get(surface)?.version ?? null
export const tiledContentIdentity = (surface: AnimationCelSurface) => {
  const owner = owners.get(surface)
  return owner?.version ? owner.identity : null
}

const materialize = (version: TiledRaster): Pixels => {
  const words = version.readRegion(0, 0, version.width, version.height)
  return version.format === 'indexed' ? words : new Uint8ClampedArray(words.buffer)
}

const bind = (surface: AnimationCelSurface, owner: Owner) => {
  if (owners.get(surface) === owner) return
  forgetTiledBinding(surface)
  owners.set(surface, owner)
  delete surface.runtimeRaster
  Object.defineProperty(surface, 'pixels', {
    configurable: true, enumerable: true,
    get(): Pixels {
      // A returned view can escape forever. Switch ALL logical aliases to one
      // mutable buffer; never silently treat the old publication as current.
      if (owner.editing) throw new Error('Mutable pixels requested inside a tiled edit')
      if (owner.version) { owner.legacy = materialize(owner.version); owner.version = null }
      return owner.legacy!
    },
    set(value: Pixels) {
      forgetTiledBinding(surface)
      Object.defineProperty(surface, 'pixels', { configurable: true, enumerable: true, writable: true, value })
    }
  })
}

export function forgetTiledBinding(surface: AnimationCelSurface): void {
  if (owners.get(surface)?.editing) throw new Error('Cannot replace storage inside a tiled edit')
  owners.delete(surface)
}
export function initializeBlankTiledSurface(surface: AnimationCelSurface): void {
  bind(surface, fork(TiledRaster.empty(surface.width, surface.height, surface.format)))
}
export function bindDecodedPublication(surface: AnimationCelSurface, version: TiledRaster): void { bind(surface, fork(version)) }
export function assignTiledStorage(target: AnimationCelSurface, source: AnimationCelSurface, copy: boolean): boolean {
  const owner = owners.get(source)
  if (!owner?.version) return false
  bind(target, copy ? fork(owner.version) : owner)
  return true
}

export function editTiledSurface<T>(surface: AnimationCelSurface, action: (draft: TileMutation) => T, invalidate: (key: object) => void): T {
  const owner = owners.get(surface)!, base = owner.version!
  if (owner.editing) throw new Error('Nested tiled edit')
  owner.editing = true
  let result!: T
  try {
    const { storage } = base.edit(draft => { result = action(draft); return result })
    if (storage !== base) { owner.version = storage; invalidate(owner.identity) }
    return result
  } finally { owner.editing = false }
}
