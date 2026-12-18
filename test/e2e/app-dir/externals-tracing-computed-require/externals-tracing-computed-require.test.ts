import { nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'

// `my-wasm-pkg` is listed in `serverExternalPackages`, so it's loaded by Node.js at runtime. It
// loads its CommonJS glue code through computed paths, which file tracing has to evaluate.
describe('externals-tracing-computed-require', () => {
  const { next, isNextStart, isTurbopack } = nextTestSetup({
    files: __dirname,
    dependencies: {
      'my-wasm-pkg': 'file:./my-wasm-pkg',
    },
  })

  it('should load the glue code of the external package', async () => {
    const res = await next.fetch('/api/x')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      sum: 3,
      wasmByteLength: 30,
      otherValue: 'other',
    })
  })

  if (isNextStart && isTurbopack) {
    it('should trace the glue code of the external package', async () => {
      const routeDir = path.join(next.testDir, '.next/server/app/api/x')
      const { files } = JSON.parse(
        await fs.promises.readFile(
          path.join(routeDir, 'route.js.nft.json'),
          'utf8'
        )
      )
      const packageDir = await fs.promises.realpath(
        path.join(next.testDir, 'node_modules/my-wasm-pkg')
      )
      const tracedFiles = await Promise.all(
        (files as string[]).map(async (file) => {
          const absolute = path.join(routeDir, file)
          return path
            .relative(packageDir, await fs.promises.realpath(absolute))
            .split(path.sep)
            .join('/')
        })
      )
      expect(tracedFiles).toEqual(
        expect.arrayContaining([
          'index.js',
          'wasm/my_wasm.cjs',
          'wasm/other.cjs',
          'wasm/my_wasm_bg.wasm',
        ])
      )
    })
  }
})
