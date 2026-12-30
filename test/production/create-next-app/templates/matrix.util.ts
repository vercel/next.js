import { resolveNextTgzFilename, run, tryNextDev, useTempDir } from '../utils'

// Each test creates and installs a project. The Pages Router cases also
// build and start it. Cold installs and Webpack builds need extra headroom.
const PER_TEST_TIMEOUT_MS = 5 * 60 * 1000

const defaultImportAlias = '--import-alias=@/*'

// srcDir and reactCompiler don't interact, so exercise them together.
const templateVariants = ['--js', '--ts'].flatMap((language) =>
  [
    ['--src-dir', '--react-compiler', '--no-agents-md'],
    ['--no-src-dir', '--no-react-compiler', '--no-agents-md'],
  ].flatMap((sourceFlags) =>
    ['--tailwind', '--no-tailwind'].map((tailwind) => ({
      language,
      sourceFlags,
      tailwind,
    }))
  )
)

// Each entry file selects one variant so installations and builds can run
// independently. For each router and import alias, cover variants 1 through 8.
export function registerMatrixTest({
  pagesOrApp,
  variant,
  importAlias = defaultImportAlias,
}: {
  pagesOrApp: 'app' | 'pages'
  variant: number
  importAlias?:
    | '--import-alias=@/*'
    | '--import-alias=@acme/*'
    | '--no-import-alias'
}) {
  const definition = templateVariants[variant - 1]
  if (!definition) {
    throw new Error(`Unknown create-next-app template variant ${variant}`)
  }

  const isApp = pagesOrApp === 'app'
  const flags = [
    isApp ? '--app' : '--no-app',
    definition.language,
    importAlias,
    '--eslint',
    ...definition.sourceFlags,
    definition.tailwind,
  ]

  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it(
    flags.join(' '),
    async () => {
      await useTempDir(async (cwd) => {
        const projectName = `cna-matrix-${pagesOrApp}-0`
        const { exitCode } = await run(
          [
            projectName,
            ...flags,
            ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
          ],
          nextTgzFilename,
          {
            cwd,
          }
        )
        expect(exitCode).toBe(0)

        // The App Router template suites cover build and start separately.
        // A fresh App Router project can fail to prerender `_global-error`
        // with `__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES=true`.
        if (!isApp) {
          await tryNextDev({
            cwd,
            projectName,
            isApp,
          })
        }
      })
    },
    PER_TEST_TIMEOUT_MS
  )
}
