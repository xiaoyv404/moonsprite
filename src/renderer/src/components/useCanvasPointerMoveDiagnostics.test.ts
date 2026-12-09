import { renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { DocumentSession } from '@/store/workspace'
import { configureRuntimeDiagnostics, resetRuntimeDiagnosticsForTests, runtimeDiagnosticSnapshot } from '@/core/runtime-diagnostics'
import { useCanvasPointerMoveDiagnostics } from './useCanvasPointerMoveDiagnostics'

afterEach(() => { resetRuntimeDiagnosticsForTests(); vi.restoreAllMocks() })

it('attributes a queued move to its actual route and excludes handler time from its wait', () => {
  configureRuntimeDiagnostics(() => {})
  let now = 200
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const session = { document: { id: 'doc', activeLayerId: 'layer' }, tool: 'pencil', inkMode: 'copy-alpha-color', brushSize: 32, brushShape: 'round' } as DocumentSession
  let operation = 'draw'
  const { result, unmount } = renderHook(() => useCanvasPointerMoveDiagnostics(() => session, () => {
    now += 45
    return operation
  }))
  const move = (timeStamp: number) => result.current({ timeStamp, buttons: 1, pointerType: 'mouse' } as React.PointerEvent<HTMLCanvasElement>)
  move(150)
  operation = 'pan'
  move(now)
  unmount()
  const events = runtimeDiagnosticSnapshot()
  expect(events.filter(e => e.name === 'canvas.pointer-move').map(e => e.detail.operation)).toEqual(['draw', 'pan'])
  expect(events[0].detail).toMatchObject({ durationMs: 45, inputWaitMs: 50, inkMode: 'copy-alpha-color', brushSize: 32 })
  expect(events.find(e => e.name === 'canvas.input.wait')?.detail).toMatchObject({ input: 'pointer-move', operation: 'draw', maxMs: 50, samples: 1 })
})
