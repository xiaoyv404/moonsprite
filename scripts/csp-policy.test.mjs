import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { allowsTauriIpc } from './csp-policy.mjs'

test('accepts ipc.localhost only as an exact connect-src URL host', () => {
  assert.equal(allowsTauriIpc("default-src 'self'; connect-src 'self' http://ipc.localhost ws:"), true)
  assert.equal(allowsTauriIpc("connect-src 'self' http://evil.test/http://ipc.localhost"), false)
  assert.equal(allowsTauriIpc("connect-src 'self' http://ipc.localhost.evil.test"), false)
  assert.equal(allowsTauriIpc("script-src http://ipc.localhost"), false)
})

test('editor permits both native loopback transports for binary requests', () => {
  const html = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8')
  const connect = html.match(/connect-src ([^;]+)/)?.[1].split(/\s+/) ?? []
  for (const transport of ['ipc://localhost', 'http://ipc.localhost']) assert.ok(connect.includes(transport), transport)
})
