import path from 'path'
import fs from 'fs-extra'
import { nextTestSetup } from 'e2e-utils'
import escapeStringRegexp from 'escape-string-regexp'
import { postcssPluginDeps } from './postcss-plugin-deps'

describe('CSS Customization', () => {
  ;(process.env.IS_TURBOPACK_TEST ? describe.skip : describe)(
    'production mode',
    () => {
      describe('Basic CSS', () => {
        const { next } = nextTestSetup({
          files: path.join(__dirname, 'css-fixtures/custom-configuration'),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        beforeAll(async () => {
          await next.build()
        })

        it('should compile successfully', () => {
          expect(next.cliOutput).toMatch(/Compiled successfully/)
        })

        it(`should've compiled and prefixed`, async () => {
          const cssFolder = path.join(next.testDir, '.next/static/css')

          const files = await fs.readdir(cssFolder)
          const cssFiles = files.filter((f: string) => /\.css$/.test(f))

          expect(cssFiles.length).toBe(1)
          const cssContent = await fs.readFile(
            path.join(cssFolder, cssFiles[0]),
            'utf8'
          )
          expect(
            cssContent.replace(/\/\*.*?\*\//g, '').trim()
          ).toMatchInlineSnapshot(
            `"@media (480px <= width < 768px){::placeholder{color:green}}.video{max-width:400px;max-height:300px}"`
          )

          expect(cssContent).toMatch(
            /\/\*#\s*sourceMappingURL=(.+\.map)\s*\*\//
          )
        })

        it(`should've emitted a source map`, async () => {
          const cssFolder = path.join(next.testDir, '.next/static/css')

          const files = await fs.readdir(cssFolder)
          const cssMapFiles = files.filter((f: string) => /\.css\.map$/.test(f))

          expect(cssMapFiles.length).toBe(1)
          const cssMapContent = (
            await fs.readFile(path.join(cssFolder, cssMapFiles[0]), 'utf8')
          ).trim()

          const { version, mappings, sourcesContent } =
            JSON.parse(cssMapContent)
          expect({ version, mappings, sourcesContent }).toMatchInlineSnapshot(`
{
  "mappings": "AACA,gCACE,cACE,WACF,CACF,CAGA,OACE,eAA0B,CAA1B,gBACF",
  "sourcesContent": [
    "/* this should pass through untransformed */
@media (480px <= width < 768px) {
  ::placeholder {
    color: green;
  }
}

/* this should be transformed to width/height */
.video {
  -xyz-max-size: 400px 300px;
}
",
  ],
  "version": 3,
}
`)
        })
      })

      describe('Correct CSS Customization Array', () => {
        const { next } = nextTestSetup({
          files: path.join(__dirname, 'css-fixtures/custom-configuration-arr'),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        beforeAll(async () => {
          await next.build()
        })

        it('should compile successfully', () => {
          expect(next.cliOutput).toMatch(/Compiled successfully/)
        })

        it(`should've compiled and prefixed`, async () => {
          const cssFolder = path.join(next.testDir, '.next/static/css')

          const files = await fs.readdir(cssFolder)
          const cssFiles = files.filter((f: string) => /\.css$/.test(f))

          expect(cssFiles.length).toBe(1)
          const cssContent = await fs.readFile(
            path.join(cssFolder, cssFiles[0]),
            'utf8'
          )
          expect(
            cssContent.replace(/\/\*.*?\*\//g, '').trim()
          ).toMatchInlineSnapshot(
            `"@media (480px <= width < 768px){a:before{content:""}::placeholder{color:green}}.video{max-width:6400px;max-height:4800px;max-width:400rem;max-height:300rem}"`
          )

          expect(cssContent).toMatch(
            /\/\*#\s*sourceMappingURL=(.+\.map)\s*\*\//
          )
        })

        it(`should've emitted a source map`, async () => {
          const cssFolder = path.join(next.testDir, '.next/static/css')

          const files = await fs.readdir(cssFolder)
          const cssMapFiles = files.filter((f: string) => /\.css\.map$/.test(f))

          expect(cssMapFiles.length).toBe(1)
          const cssMapContent = (
            await fs.readFile(path.join(cssFolder, cssMapFiles[0]), 'utf8')
          ).trim()

          const { version, mappings, sourcesContent } =
            JSON.parse(cssMapContent)
          expect({ version, mappings, sourcesContent }).toMatchInlineSnapshot(`
{
  "mappings": "AACA,gCACE,SACE,UACF,CACA,cACE,WACF,CACF,CAGA,OACE,gBAA4B,CAA5B,iBAA4B,CAA5B,gBAA4B,CAA5B,iBACF",
  "sourcesContent": [
    "/* this should pass through untransformed */
@media (480px <= width < 768px) {
  a::before {
    content: '';
  }
  ::placeholder {
    color: green;
  }
}

/* this should be transformed to width/height */
.video {
  -xyz-max-size: 400rem 300rem;
}
",
  ],
  "version": 3,
}
`)
        })
      })

      describe('Correct CSS Customization custom loader', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/custom-configuration-loader'
          ),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        beforeAll(async () => {
          await next.build()
        })

        it('should compile successfully', () => {
          expect(next.cliOutput).toMatch(
            /Built-in CSS support is being disabled/
          )
          expect(next.cliOutput).toMatch(/Compiled successfully/)
        })

        it(`should've applied style`, async () => {
          const pagesFolder = path.join(
            next.testDir,
            '.next/static/chunks/pages'
          )

          const files = await fs.readdir(pagesFolder)
          const indexFiles = files.filter((f: string) =>
            /^index.+\.js$/.test(f)
          )

          expect(indexFiles.length).toBe(1)
          const indexContent = await fs.readFile(
            path.join(pagesFolder, indexFiles[0]),
            'utf8'
          )
          expect(indexContent).toMatch(/\.my-text\.jsx-[0-9a-z]+{color:red}/)
        })
      })

      describe('Correct CSS Customization with CommonJS plugins that also export default', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/custom-configuration-cjs-plugin'
          ),
          skipStart: true,
          dependencies: {
            'cjs-postcss-no-options': 'file:./cjs-postcss-no-options',
            'cjs-postcss-with-options': 'file:./cjs-postcss-with-options',
          },
        })

        beforeAll(async () => {
          await next.build()
        })

        it('should compile successfully', () => {
          expect(next.cliOutput).toMatch(/Compiled successfully/)
        })

        it(`should've applied module.exports instead of default`, async () => {
          const cssFolder = path.join(next.testDir, '.next/static/css')

          const files = await fs.readdir(cssFolder)
          const cssFiles = files.filter((f: string) => /\.css$/.test(f))

          expect(cssFiles.length).toBe(1)
          const cssContent = await fs.readFile(
            path.join(cssFolder, cssFiles[0]),
            'utf8'
          )
          expect(
            cssContent.replace(/\/\*.*?\*\//g, '').trim()
          ).toMatchInlineSnapshot(
            `".cjs-no-options{color:red}.cjs-with-options{max-width:10px}"`
          )
        })
      })

      // Loading ESM-only plugins relies on require(esm), which is unflagged
      // only on Node.js 20.19+ / 22.12+.
      ;((process.features as { require_module?: boolean }).require_module
        ? describe
        : describe.skip)(
        'Correct CSS Customization with ESM-only plugins',
        () => {
          const { next } = nextTestSetup({
            files: path.join(
              __dirname,
              'css-fixtures/custom-configuration-esm-plugin'
            ),
            skipStart: true,
            dependencies: {
              'esm-postcss-no-options': 'file:./esm-postcss-no-options',
              'esm-postcss-with-options': 'file:./esm-postcss-with-options',
            },
          })

          beforeAll(async () => {
            await next.build()
          })

          it('should compile successfully', () => {
            expect(next.cliOutput).toMatch(/Compiled successfully/)
          })

          it(`should've applied the plugins`, async () => {
            const cssFolder = path.join(next.testDir, '.next/static/css')

            const files = await fs.readdir(cssFolder)
            const cssFiles = files.filter((f: string) => /\.css$/.test(f))

            expect(cssFiles.length).toBe(1)
            const cssContent = await fs.readFile(
              path.join(cssFolder, cssFiles[0]),
              'utf8'
            )
            expect(
              cssContent.replace(/\/\*.*?\*\//g, '').trim()
            ).toMatchInlineSnapshot(
              `".esm-no-options{color:red}.esm-with-options{max-width:10px}"`
            )
          })
        }
      )

      describe('Bad CSS Customization', () => {
        const { next } = nextTestSetup({
          files: path.join(__dirname, 'css-fixtures/bad-custom-configuration'),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        beforeAll(async () => {
          await next.build()
        })

        it('should compile successfully', () => {
          expect(next.cliOutput).toMatch(/Compiled successfully/)
          expect(next.cliOutput).toMatch(
            /field which is not supported.*?sourceMap/
          )
          ;[
            'postcss-modules-values',
            'postcss-modules-scope',
            'postcss-modules-extract-imports',
            'postcss-modules-local-by-default',
            'postcss-modules',
          ].forEach((plugin) => {
            expect(next.cliOutput).toMatch(
              new RegExp(`Please remove the.*?${escapeStringRegexp(plugin)}`)
            )
          })
        })

        it(`should've compiled and prefixed`, async () => {
          const cssFolder = path.join(next.testDir, '.next/static/css')

          const files = await fs.readdir(cssFolder)
          const cssFiles = files.filter((f: string) => /\.css$/.test(f))

          expect(cssFiles.length).toBe(1)
          const cssContent = await fs.readFile(
            path.join(cssFolder, cssFiles[0]),
            'utf8'
          )
          expect(
            cssContent.replace(/\/\*.*?\*\//g, '').trim()
          ).toMatchInlineSnapshot(`".video{max-width:400px;max-height:300px}"`)

          expect(cssContent).toMatch(
            /\/\*#\s*sourceMappingURL=(.+\.map)\s*\*\//
          )
        })

        it(`should've emitted a source map`, async () => {
          const cssFolder = path.join(next.testDir, '.next/static/css')

          const files = await fs.readdir(cssFolder)
          const cssMapFiles = files.filter((f: string) => /\.css\.map$/.test(f))

          expect(cssMapFiles.length).toBe(1)
        })
      })
    }
  )
})
