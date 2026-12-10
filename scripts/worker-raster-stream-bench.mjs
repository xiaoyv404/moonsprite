// Streams timed pointer moves into the production raster workers in worker_threads
// and measures how far each published patch lags the input that produced it.
// Usage: node scripts/worker-raster-stream-bench.mjs [--hz=240] [--points=300] [--out=file]
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { parseArgs } from 'node:util'
import { build } from 'vite'

const { values } = parseArgs({ options: { hz: { type: 'string', default: '240' }, points: { type: 'string', default: '300' }, out: { type: 'string' } } })
const hz = Number(values.hz), count = Number(values.points)
assert(Number.isFinite(hz) && hz > 0 && Number.isInteger(count) && count > 1)
const dir = await mkdtemp(join(tmpdir(), 'moonsprite-worker-bench-'))
const results = {}
try {
  const driver = join(dir, 'driver.mjs')
  await copyFile(new URL('./worker-raster-stream-driver.mjs', import.meta.url), driver)
  // Build the application's real default dynamics so every mapping is present.
  const defaultsDir = join(dir, 'defaults')
  await build({ configFile: false, root: process.cwd(), logLevel: 'silent', build: { outDir: defaultsDir, minify: false, lib: { entry: 'src/renderer/src/core/pressure.ts', formats: ['es'] }, rollupOptions: { output: { entryFileNames: 'defaults.js' } } } })
  const { DEFAULT_BRUSH_DYNAMICS_SETTINGS } = await import(join(defaultsDir, 'defaults.js'))
  const brushDynamics = JSON.parse(JSON.stringify(DEFAULT_BRUSH_DYNAMICS_SETTINGS))
  for (const [route, entry] of [['uniform', 'src/renderer/src/workers/raster-stroke.worker.ts'], ['general', 'src/renderer/src/workers/general-raster-stroke.worker.ts']]) {
    const outDir = join(dir, route)
    // Use an inline config so the app's root and plugins do not rewrite the entry path.
    await build({ configFile: false, root: process.cwd(), logLevel: 'silent', build: { outDir, minify: false, lib: { entry, formats: ['es'] }, rollupOptions: { output: { entryFileNames: 'worker.js' } } } })
    results[route] = await new Promise((resolve, reject) => {
      const thread = new Worker(driver, { workerData: { file: join(outDir, 'worker.js'), hz, count, inkMode: 'copy-alpha-color', route, brushDynamics } })
      thread.once('error', reject)
      thread.once('message', message => message.error ? reject(new Error(message.error)) : resolve(message))
    })
  }
} finally { await rm(dir, { recursive: true, force: true }) }
assert.equal(results.uniform.after, results.general.after, 'Final pixels differ between worker routes')
assert(results.uniform.changedPixels > 0, 'The replay painted nothing')
const report = { hz, points: count, ...results }
if (values.out) await writeFile(values.out, JSON.stringify(report) + '\n')
console.log(JSON.stringify(report, null, 2))
