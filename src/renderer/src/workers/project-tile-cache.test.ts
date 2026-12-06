import { expect, it } from 'vitest'
import { createDocument } from '@/core/document-model'
import type { TileRequest } from '@/core/project-tile-transfer'
import { ProjectTileCache } from './project-tile-cache'

it('pins active jobs across eviction, negotiates again after reset and rejects incomplete commits', () => {
  const cache = new ProjectTileCache(4)
  const begin = (id: number, key: number): Extract<TileRequest, { kind: 'begin' }> => ({ kind: 'begin', id,
    payload: { document: createDocument('pin', 1, 1, 'indexed'), includePreview: false, incremental: false, compressionLevel: 1, resourceRevisions: [], layerStorageOrigins: [] },
    owners: [{ slots: [0, 1], tiles: [{ index: 0, id: key, byteLength: 4 }] }] })
  const upload = (id: number, key: number) => cache.receive({ kind: 'tiles', id, seq: 1, tiles: [{ id: key, words: Uint32Array.of(key) }] })
  expect(cache.begin(begin(1, 5))).toEqual({ kind: 'missing', ids: [5] }); upload(1, 5)
  expect(cache.begin(begin(2, 5))).toEqual({ kind: 'missing', ids: [] })
  expect(cache.begin(begin(3, 9))).toEqual({ kind: 'missing', ids: [9] }); upload(3, 9)
  expect(cache.begin(begin(4, 5))).toEqual({ kind: 'missing', ids: [5] })
  expect(() => cache.commit(4)).toThrow('Incomplete snapshot')
  for (const id of [1, 2]) {
    const doc = cache.commit(id).document, runtime = doc.layers[0].runtimeRaster!
    expect(new Uint32Array(runtime.data.buffer)[0]).toBe(5)
    expect(doc.animation!.cels[0].surface!.runtimeRaster).toBe(runtime)
  }
  cache.abort(3); expect(() => cache.commit(3)).toThrow()
  expect(new ProjectTileCache().begin(begin(5, 9))).toEqual({ kind: 'missing', ids: [9] })
})
