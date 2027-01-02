import { nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'

// `my-esm-wasm-pkg` is an ESM package (`"type": "module"`) that is listed in
// `serverExternalPackages`. It loads CommonJS glue code from a folder with its own `package.json`
// (`"type": "commonjs"`). When deployed, only traced files are available, so the nested
// `package.json` has to be traced too. Otherwise Node.js loads the glue code as ESM.
describe('externals-tracing-nested-package-type', () => {
  const { next, isNextStart, isTurbopack } = nextTestSetup({
    files: __dirname,
    dependencies: {
      'my-esm-wasm-pkg': 'file:./my-esm-wasm-pkg',
    },
  })

  it('should load the CommonJS glue code of the external package', async () => {
    const res = await next.fetch('/api/x')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ sum: 3 })
  })

  if (isNextStart && isTurbopack) {
    it('should trace the package.json next to the glue code', async () => {
      const routeDir = path.join(next.testDir, '.next/server/app/api/x')
      const { files } = JSON.parse(
        await fs.promises.readFile(
          path.join(routeDir, 'route.js.nft.json'),
          'utf8'
        )
      )
      const packageDir = await fs.promises.realpath(
        path.join(next.testDir, 'node_modules/my-esm-wasm-pkg')
      )
      const tracedFiles = await Promise.all(
        (files as string[]).map(async (file) =>
          path
            .relative(
              packageDir,
              await fs.promises.realpath(path.join(routeDir, file))
            )
            .split(path.sep)
            .join('/')
        )
      )
      expect(tracedFiles).toEqual(
        expect.arrayContaining([
          'package.json',
          'node/index.js',
          'wasm/my_wasm.js',
          'wasm/package.json',
        ])
      )
    })
  }
})
