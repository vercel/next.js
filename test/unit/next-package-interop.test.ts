import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const root = dirname(require.resolve('next/package.json'))

describe('Next.js package interop', () => {
  it('shares a synchronous factory between ESM, CommonJS and the TypeScript plugin', () => {
    // Use Node's real loaders rather than Jest's CommonJS transform.
    execFileSync(process.execPath, [
      '--input-type=module',
      '--eval',
      `
        import assert from 'node:assert/strict'
        import { createRequire } from 'node:module'
        import { pathToFileURL } from 'node:url'
        import next from 'next'
        import { NextRequest } from 'next/server.js'
        const require = createRequire(import.meta.url)
        const pkg = require('next/package.json')
        const entry = new URL(pkg.module, pathToFileURL(require.resolve('next/package.json')))
        assert.equal((await import(entry)).default, next)
        assert.equal(require('next'), next)
        assert.equal(require('next/server').NextRequest, NextRequest)
        assert.equal(typeof require('next/jest'), 'function')
        assert.equal(typeof next({ typescript: require('typescript') }).create, 'function')
        const app = next({ dev: false })
        assert.equal(typeof app.getRequestHandler(), 'function')
        await app.close()
      `,
    ])
  })

  it('keeps the legacy require paths without eagerly loading CLI implementations', () => {
    execFileSync(process.execPath, [
      '--eval',
      `
      const assert = require('node:assert/strict')
      for (const [command, name] of [['build', 'nextBuild'], ['dev', 'nextDev'], ['start', 'nextStart']]) {
        const entry = 'next/dist/cli/next-' + command
        assert.equal(typeof require(entry)[name], 'function')
        assert.ok(require.resolve(entry + '.mjs'))
      }
      assert.equal(typeof require('next/dist/cli/next-build').saveCpuProfile, 'function')
      assert.equal(typeof require('next/dist/server/lib/start-server').startServer, 'function')
      assert.ok(!require.cache[require.resolve('next/dist/build')])
      assert.ok(!require.cache[require.resolve('next/dist/server/lib/router-server')])
    `,
    ])
    expect(
      execFileSync(
        process.execPath,
        [join(root, 'dist/bin/next'), '--version'],
        { encoding: 'utf8' }
      )
    ).toContain(require('next/package.json').version)
  })

  it('ships one browser bootstrap and one copy of each route template', () => {
    for (const entry of [
      'app-next',
      'app-next-turbopack',
      'next',
      'next-turbopack',
    ]) {
      expect(
        readFileSync(join(root, 'dist/client', entry + '.js'), 'utf8')
      ).toMatch(/^import /m)
      expect(existsSync(join(root, 'dist/esm/client', entry + '.js'))).toBe(
        false
      )
    }
    for (const entry of [
      'app-page',
      'app-route',
      'pages',
      'pages-api',
      'middleware',
    ]) {
      expect(
        existsSync(join(root, 'dist/esm/build/templates', entry + '.js'))
      ).toBe(true)
      expect(
        existsSync(join(root, 'dist/build/templates', entry + '.js'))
      ).toBe(false)
    }
  })
})
