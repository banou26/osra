import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { build, type Rollup } from 'vite'

// A CommonJS consumer requires osra through the published exports map, resolved here by the package's
// self-reference, so this reads package.json exactly as an installed copy would. With an `import` condition
// alone, require() met ERR_PACKAGE_PATH_NOT_EXPORTED (osra 0.6.13; 22 of @fkn/lib's 31 require entries
// failed on it). Node loads an ES module through require() from 22.12. Needs `npm run build` first.
const require = createRequire(import.meta.url)

test('require resolves osra to the file import resolves', () => {
  assert.equal(require.resolve('osra'), fileURLToPath(import.meta.resolve('osra')))
  assert.equal(require.resolve('osra/build/index'), fileURLToPath(import.meta.resolve('osra/build/index')))
})

test('require loads osra, and it is the same module import loads', async () => {
  const required = require('osra') as typeof import('osra')
  assert.equal(typeof required.expose, 'function')
  assert.equal(required.expose, (await import('osra')).expose)
  assert.equal((require('osra/build/index') as typeof import('osra')).expose, required.expose)
})

// Jest's jsdom environment has neither, and an app's tests load osra whether they use CBOR or not
test('osra loads without TextEncoder and TextDecoder', () => {
  // node loads its fetch, which needs them, at the first mention of one of its classes
  const script = `Response; WebSocket; delete globalThis.TextEncoder; delete globalThis.TextDecoder; await import(${JSON.stringify(import.meta.resolve('osra'))})`
  execFileSync(process.execPath, ['--input-type=module', '--eval', script], { stdio: 'pipe' })
})

// 0.6.18 to 0.6.20 named every kind of value where a value is boxed, so an app that boxes with its own kinds alone
// kept 34 kB of osra in place of 3
test('a bundle that boxes values keeps none of the kinds it does not name', async () => {
  const sizeOf = async (name: string) => {
    const entry = 'virtual:entry'
    const { output } = await build({
      configFile: false,
      logLevel: 'silent',
      plugins: [{
        name: 'entry',
        resolveId: id => id === entry ? id : undefined,
        load: id => id === entry ? `import { ${name} } from ${JSON.stringify(require.resolve('osra'))}; console.log(${name})` : undefined,
      }],
      build: { target: 'esnext', write: false, rollupOptions: { input: entry } },
    }) as Rollup.RollupOutput
    return output[0].code.length
  }
  const [boxing, everything] = [await sizeOf('recursiveBox'), await sizeOf('expose')]
  assert.ok(boxing < everything / 4, `${boxing} of ${everything} characters`)
})
