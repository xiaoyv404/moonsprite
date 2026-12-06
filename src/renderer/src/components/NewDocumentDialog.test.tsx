import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { NewDocumentDialog } from './NewDocumentDialog'

afterEach(cleanup)

it('keeps the form open through a failed creation and closes once after a successful retry', async () => {
  let fail!: (error: Error) => void
  const create = vi.fn<() => Promise<void>>()
    .mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject }))
    .mockResolvedValueOnce(undefined)
  const close = vi.fn()
  const view = render(<NewDocumentDialog open onCreate={create} onClose={close} />)
  const form = view.getByRole('form')
  const name = form.querySelector('input[type="text"]') ?? form.querySelector('input')!
  fireEvent.change(name, { target: { value: 'Sprite A' } })
  fireEvent.submit(form)
  fireEvent.submit(form)
  expect(create).toHaveBeenCalledTimes(1)
  expect(close).not.toHaveBeenCalled()
  await act(async () => { fail(new Error('Canvas allocation failed')) })
  expect(view.getByRole('alert').textContent).toBe('Canvas allocation failed')
  expect(close).not.toHaveBeenCalled()
  expect((name as HTMLInputElement).value).toBe('Sprite A')
  await act(async () => { fireEvent.submit(form) })
  expect(create).toHaveBeenCalledTimes(2)
  expect(close).toHaveBeenCalledTimes(1)
})
