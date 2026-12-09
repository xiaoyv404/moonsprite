// macOS: node scripts/desktop-raster-replay.mjs --label=baseline --source=/path/to/checkout
// Build the Tauri debug host once with pnpm dev. Its compiled devUrl must match --port.
// Candidate runs require --expect-worker and compare against --reference=baseline.jsonl.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { build, preview } from 'vite'

const { values } = parseArgs({ options: {
  source: { type: 'string', default: '.' }, host: { type: 'string', default: 'src-tauri/target/debug/moonsprite' },
  label: { type: 'string', default: 'candidate' }, port: { type: 'string', default: '5173' },
  repeats: { type: 'string', default: '3' }, output: { type: 'string' }, reference: { type: 'string' },
  'expect-worker': { type: 'boolean' }, presentation: { type: 'boolean' }, scenario: { type: 'string', default: 'ordinary' }, chromium: { type: 'string' }
} })
assert(['ordinary', 'pressure', 'perfect-pixel', 'expansion'].includes(values.scenario))
const source = resolve(values.source)
const port = Number(values.port)
const repeats = Number(values.repeats)
assert(Number.isSafeInteger(repeats) && repeats > 0)
const output = values.output ?? `output/desktop-performance/raster-stroke-${values.label}.jsonl`
const reference = values.reference && (await readFile(values.reference, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
const token = randomUUID()
const bundle = await mkdtemp(join(tmpdir(), 'moonsprite-raster-replay-'))
const client = await readFile(new URL('./desktop-raster-replay-client.js', import.meta.url), 'utf8')
const configFile = join(source, 'vite.config.ts')
await build({ configFile, mode: 'performance-production', build: { outDir: bundle }, logLevel: 'warn', plugins: [{
  name: 'desktop-raster-replay',
  transform(code, id) {
    if (id.endsWith('/performance/benchmark-harness.ts')) return code + '\n' + client + '\nrunRasterReplay(' + JSON.stringify({ token, repeats, presentation: values.presentation, scenario: values.scenario }) + ')'
  }
}] })
let done, fail
const finished = new Promise((yes, no) => { done = yes; fail = no })
const rows = []
const server = await preview({ configFile, build: { outDir: bundle }, preview: { host: 'localhost', port, strictPort: true }, plugins: [{
  name: 'desktop-raster-results', configurePreviewServer(server) {
    server.middlewares.use(async (request, response, next) => {
      if (request.url === '/') { response.writeHead(302, { Location: '/?moonsprite-perf=1' }).end(); return }
      if (request.url !== '/' + token || request.method !== 'POST') return next()
      try {
        let body = ''
        for await (const chunk of request) body += chunk
        const message = JSON.parse(body)
        response.end('ok')
        if (message.error) return fail(new Error(message.error))
        if (message.done) return done()
        assert.equal(message.tauri, !values.chromium)
        assert(message.visible && message.moveSamples > 0)
        assert.equal(message.historyEntries, 1)
        assert.equal(message.after, message.redone)
        assert.equal(message.before, message.undone)
        assert.notEqual(message.before, message.after)
        if (values['expect-worker']) assert(message.workerPatches > 0, 'Gesture completed without a raster Worker patch')
        if (reference) {
          const ref = reference.find(row => row.ink === message.ink && row.moveSamples === message.moveSamples)
          assert(ref, 'Missing reference case')
          assert.equal(message.after, ref.after, 'Final layer differs from baseline')
          if (ref.finalLayer) for (const field of ['finalLayer', 'undoneLayer', 'redoneLayer']) assert.deepEqual(message[field], ref[field])
        }
        rows.push({ label: values.label, ...message })
        console.log(message.ink, message.moveSamples, 'dispatch', message.moveMs, 'completion', message.completionMs)
      } catch (error) { response.end(); fail(error) }
    })
  }
}] })
const profile = values.chromium && await mkdtemp(join(tmpdir(), 'moonsprite-replay-profile-'))
const child = values.chromium
  ? spawn(values.chromium, ['--headless=new', '--no-first-run', '--disable-extensions', '--disable-background-networking',
      '--window-size=1440,900', '--user-data-dir=' + profile, 'http://localhost:' + port], { stdio: 'ignore' })
  : spawn(resolve(values.host), [], { stdio: 'inherit' })
child.once('error', fail)
child.once('exit', code => fail(new Error('Replay host exited: ' + code)))
const timeout = setTimeout(() => fail(new Error('Desktop replay timed out')), 180000)
try {
  await finished
  assert.equal(rows.length, repeats * (values.scenario === 'ordinary' ? 6 : 1))
  await writeFile(output, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
} finally {
  clearTimeout(timeout)
  const exited = child.exitCode === null && child.signalCode === null && new Promise(resolve => child.once('exit', resolve))
  child.kill()
  if (exited) await exited
  if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 3 })
  await server.close()
  await rm(bundle, { recursive: true, force: true })
}
