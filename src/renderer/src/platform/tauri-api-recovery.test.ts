import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
  Channel: class {
    onmessage: ((event: unknown) => void) | null = null
  }
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }))

import { createTauriApi } from './tauri-api'
import { configureRuntimeDiagnostics, setRuntimeDiagnosticCollection, type RuntimeDiagnosticEvent } from '@/core/runtime-diagnostics'

describe('Tauri recovery transport', () => {
  beforeEach(() => {
    mocks.invoke.mockReset().mockResolvedValue(undefined)
    mocks.listen.mockReset().mockResolvedValue(() => undefined)
  })

  it('sends recovery archives as raw bytes instead of expanding them into number arrays', async () => {
    const data = new Uint8Array([1, 2, 3, 4])
    await createTauriApi().writeRecovery('draft-1', '草稿 恢复', data)

    expect(mocks.invoke).toHaveBeenCalledWith('write_recovery', data, {
      headers: {
        'x-moonsprite-recovery-id': 'draft-1',
        'x-moonsprite-recovery-name': '%E8%8D%89%E7%A8%BF%20%E6%81%A2%E5%A4%8D'
      }
    })
  })

  it('correlates a native timing reply with its save and leaves failures observable', async () => {
    const events: RuntimeDiagnosticEvent[] = []
    configureRuntimeDiagnostics(batch => { events.push(...batch) })
    setRuntimeDiagnosticCollection(true)
    try {
      const timing = { requestMs: 0.3, queueMs: 7, archiveMs: 4, metadataMs: 1 }
      mocks.invoke.mockResolvedValueOnce(timing).mockRejectedValueOnce(new Error('disk full'))
      const api = createTauriApi(), data = new Uint8Array([1])
      await api.writeRecovery('private-id', 'private-name', data, 'save-A')
      expect(mocks.invoke.mock.calls[0][2].headers['x-moonsprite-recovery-timing']).toBe('1')
      await expect(api.writeRecovery('private-id', 'private-name', data, 'save-B')).rejects.toThrow('disk full')
      expect(events.filter(e => e.name === 'recovery.native.write').map(e => e.detail)).toEqual([{ domain: 'native', saveId: 'save-A', ...timing }])
      setRuntimeDiagnosticCollection(false)
      await api.writeRecovery('private-id', 'private-name', data, 'stale-id')
      expect(mocks.invoke.mock.calls[2][2].headers).not.toHaveProperty('x-moonsprite-recovery-timing')
    } finally {
      configureRuntimeDiagnostics(null)
      setRuntimeDiagnosticCollection(true)
    }
  })
})
