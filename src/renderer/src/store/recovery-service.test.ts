import { describe, expect, it, vi } from 'vitest'
import { unzipSync } from 'fflate'
import type { MoonSpriteApi } from '@shared/types-platform'
import type { RecoveryRecord } from '@shared/types-files'
import { createDocument } from '@/core/document'
import { activateAnimationFrame, duplicateAnimationFrame, linkAnimationFrameCels, resolveAnimationCel } from '@/core/animation'
import { beginPixelEdit } from '@/core/history'
import { paintBrush } from '@/core/tools-brush'
import { assignRasterStorage, readSurfacePackedRegion } from '@/core/runtime-raster'
import { initializeBlankTiledSurface, publishedRaster } from '@/core/raster-storage/surface'
import { decodeProject, encodeProject } from '@/core/project-format'
import { RecoveryService } from './recovery-service'
import { configureRuntimeDiagnostics, setRuntimeDiagnosticCollection, type RuntimeDiagnosticEvent } from '@/core/runtime-diagnostics'

const api = (changes: Partial<MoonSpriteApi> = {}): MoonSpriteApi => ({
  listRecoveries: async () => [],
  readRecovery: async () => new Uint8Array(),
  writeRecovery: async () => {},
  deleteRecovery: async () => {},
  ...changes
} as MoonSpriteApi)

describe('recovery service', () => {
  it.each(['rgba', 'indexed'] as const)('captures one %s revision across drawing, frame switches and subsequent recovery', async format => {
    let resume!: () => void, captured!: () => void
    const boundary = new Promise<void>(resolve => { captured = resolve })
    vi.stubGlobal('scheduler', { yield: vi.fn().mockImplementationOnce(() => {
      captured(); return new Promise<void>(resolve => { resume = resolve })
    }).mockResolvedValue(undefined) })
    try {
      const w = 132, h = 69, document = createDocument('at capture', w, h, format), layer = document.layers[0]
      initializeBlankTiledSurface(layer)
      assignRasterStorage(document.animation!.cels[0].surface!, layer)
      const timeline = document.animation!, root = timeline.activeFrameId
      const stamp = (x: number, y: number, id: number) => paintBrush(document, layer, beginPixelEdit(layer.id), x, y, 5, document.palette.find(e => e.id === id)!.color, 'square')
      stamp(128, 65, 1)
      const independent = duplicateAnimationFrame(document); stamp(3, 3, 2)
      const linked = duplicateAnimationFrame(document)
      expect(linkAnimationFrameCels(document, root, linked, [layer.id])).toBe(true)
      const frameWords = (doc: typeof document, frame: string) => {
        const t = doc.animation!, cel = t.cels.find(c => c.layerId === layer.id && c.frameId === frame)!
        return readSurfacePackedRegion(resolveAnimationCel(t, cel)!.surface!, 0, 0, w, h)
      }
      const frames = [root, independent, linked], expected = frames.map(f => frameWords(document, f))
      const service = new RecoveryService(), write = vi.fn<MoonSpriteApi['writeRecovery']>().mockResolvedValue(undefined), bridge = api({ writeRecovery: write })
      let revision = 11
      const target = { id: document.id, document, revision: 10, currentRevisions: () => ({ revision }) }
      const saving = service.autosave(bridge, [target])
      await boundary
      const prior = publishedRaster(layer)
      expect(prior).toBeTruthy(); expect(write).not.toHaveBeenCalled()
      stamp(64, 64, 2)
      expect(publishedRaster(layer)).not.toBe(prior)
      activateAnimationFrame(document, independent); stamp(7, 7, 1)
      document.name = 'after capture'; document.palette[1].name = 'later palette'; revision++
      const later = frames.map(f => frameWords(document, f))
      for (let i = 0; i < frames.length; i++) expect(later[i]).not.toEqual(expected[i])
      resume(); await saving
      await service.autosave(bridge, [target]); await service.autosave(bridge, [target])
      expect(write).toHaveBeenCalledTimes(2)
      for (const [i, [,, bytes]] of write.mock.calls.entries()) {
        const restored = decodeProject(bytes)
        expect(restored.name).toBe(i ? 'after capture' : 'at capture')
        expect(write.mock.calls[i][1]).toBe(restored.name)
        expect(restored.palette[1].name === 'later palette').toBe(Boolean(i))
        expect(restored.animation!.activeFrameId).toBe(i ? independent : linked)
        expect(restored.animation!.cels.find(c => c.frameId === linked)!.linkedCelId).toBe(restored.animation!.cels.find(c => c.frameId === root)!.id)
        for (const [j, frame] of frames.entries()) expect(frameWords(restored, frame)).toEqual((i ? later : expected)[j])
        expect(readSurfacePackedRegion(restored.layers[0], 0, 0, w, h)).toEqual(i ? later[1] : expected[2])
      }
    } finally { resume?.(); vi.unstubAllGlobals(); vi.unstubAllEnvs() }
  })

  it('measures merged queue work once and propagates the executed save ID to the writer', async () => {
    const events: RuntimeDiagnosticEvent[] = []
    configureRuntimeDiagnostics(batch => { events.push(...batch) })
    setRuntimeDiagnosticCollection(true)
    try {
      const service = new RecoveryService(), document = createDocument('draft', 2, 2, 'rgba')
      const writeRecovery = vi.fn<MoonSpriteApi['writeRecovery']>().mockResolvedValue(undefined)
      const bridge = api({ writeRecovery }), target = { document, id: document.id, revision: 1 }
      await Promise.all([service.autosave(bridge, [target]), service.autosave(bridge, [{ ...target, revision: 2 }])])
      expect(writeRecovery).toHaveBeenCalledTimes(1)
      const id = writeRecovery.mock.calls[0][3]
      expect(id).toEqual(expect.any(String))
      expect(events.some(e => e.detail.stage === 'coalesced')).toBe(true)
      expect(events.find(e => e.detail.stage === 'queue')?.detail).toMatchObject({ operationId: id, timing: 'wait', durationMs: expect.any(Number) })
    } finally {
      configureRuntimeDiagnostics(null)
    }
  })

  it('serializes discard after an in-flight autosave', async () => {
    let releaseWrite!: () => void
    const events: string[] = []
    const bridge = api({
      writeRecovery: vi.fn(async () => {
        events.push('write:start')
        await new Promise<void>((resolve) => { releaseWrite = resolve })
        events.push('write:end')
      }),
      deleteRecovery: vi.fn(async () => { events.push('delete') })
    })
    const service = new RecoveryService()
    const document = createDocument('draft', 8, 8, 'rgba')
    const autosave = service.autosave(bridge, [{ id: document.id, document }])
    await vi.waitFor(() => expect(events).toEqual(['write:start']))
    const discard = service.discard(bridge, 'doc')
    expect(events).toEqual(['write:start'])
    releaseWrite()
    await Promise.all([autosave, discard])
    expect(events).toEqual(['write:start', 'write:end', 'delete'])
  })

  it('writes a decodable recovery without generating a gallery preview', async () => {
    let saved: Uint8Array | null = null
    const document = createDocument('large draft', 8, 8, 'rgba')
    const service = new RecoveryService()
    await service.autosave(api({ writeRecovery: async (_id, _name, data) => { saved = data } }), [{ id: document.id, document }])

    expect(saved).not.toBeNull()
    expect(unzipSync(saved!)['preview.png']).toBeUndefined()
    expect(decodeProject(saved!).name).toBe(document.name)
  })

  it('skips a recovery encode when the session revisions did not change', async () => {
    const writeRecovery = vi.fn(async () => {})
    const document = createDocument('unchanged draft', 8, 8, 'rgba')
    const service = new RecoveryService()
    const target = { id: document.id, document, revision: 4, contentRevision: 2 }
    await service.autosave(api({ writeRecovery }), [target])
    await service.autosave(api({ writeRecovery }), [target])
    expect(writeRecovery).toHaveBeenCalledTimes(1)
    await service.autosave(api({ writeRecovery }), [{ ...target, contentRevision: 3 }])
    expect(writeRecovery).toHaveBeenCalledTimes(2)
  })

  it('restores a project as a dirty recovery document', async () => {
    const document = createDocument('draft', 8, 8, 'rgba')
    const record: RecoveryRecord = { id: document.id, name: 'draft', updatedAt: '1' }
    const service = new RecoveryService()
    const restored = await service.restore(api({ readRecovery: async () => encodeProject(document) }), record)
    expect(restored.name).toBe('draft（恢复）')
    expect(restored.dirty).toBe(true)
    expect(restored.filePath).toBeNull()
    expect(restored.sourceFilePath).toBeUndefined()
  })

  it('encodes and writes multiple dirty documents one at a time', async () => {
    let releaseFirst!: () => void
    let activeWrites = 0
    let maximumActiveWrites = 0
    const writes: string[] = []
    const first = createDocument('first', 8, 8, 'rgba')
    const second = createDocument('second', 8, 8, 'rgba')
    const service = new RecoveryService()
    const writeRecovery = vi.fn(async (id: string) => {
      activeWrites += 1
      maximumActiveWrites = Math.max(maximumActiveWrites, activeWrites)
      writes.push(`${id}:start`)
      if (id === first.id) await new Promise<void>((resolve) => { releaseFirst = resolve })
      writes.push(`${id}:end`)
      activeWrites -= 1
    })

    const autosave = service.autosave(api({ writeRecovery }), [
      { id: first.id, document: first },
      { id: second.id, document: second }
    ])
    await vi.waitFor(() => expect(writes).toEqual([`${first.id}:start`]))
    expect(writeRecovery).toHaveBeenCalledTimes(1)
    releaseFirst()
    await autosave

    expect(maximumActiveWrites).toBe(1)
    expect(writes).toEqual([
      `${first.id}:start`,
      `${first.id}:end`,
      `${second.id}:start`,
      `${second.id}:end`
    ])
  })

  it('reports autosave failures while keeping the queue usable', async () => {
    const writeRecovery = vi.fn()
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(undefined)
    const service = new RecoveryService()
    const document = createDocument('draft', 8, 8, 'rgba')

    await expect(service.autosave(api({ writeRecovery }), [{ id: document.id, document }])).rejects.toThrow('自动恢复保存失败')
    await expect(service.autosave(api({ writeRecovery }), [{ id: document.id, document }])).resolves.toBeUndefined()
    expect(writeRecovery).toHaveBeenCalledTimes(2)
  })

  it('does not hide recovery deletion failures', async () => {
    const service = new RecoveryService()
    await expect(service.discard(api({ deleteRecovery: async () => { throw new Error('locked') } }), 'draft')).rejects.toThrow('locked')
  })

  it('waits for every document after one fails before reporting the batch failure', async () => {
    const first = createDocument('failing', 1, 1, 'rgba', false), second = createDocument('slow', 1, 1, 'rgba', false)
    let release!: () => void, settled = false
    const gate = new Promise<void>(resolve => { release = resolve })
    const writeRecovery = vi.fn(async id => { if (id === first.id) throw new Error('disk full'); await gate })
    const operation = new RecoveryService().autosave(api({ writeRecovery }), [{ id: first.id, document: first }, { id: second.id, document: second }])
    void operation.then(() => { settled = true }, () => { settled = true })
    const rejection = expect(operation).rejects.toThrow('自动恢复保存失败')
    await vi.waitFor(() => expect(writeRecovery).toHaveBeenCalledTimes(2))
    expect(settled).toBe(false)
    release()
    await rejection
    expect(settled).toBe(true)
  })
})
