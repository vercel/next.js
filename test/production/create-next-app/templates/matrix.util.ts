import { resolveNextTgzFilename, run, tryNextDev, useTempDir } from '../utils'
import { shouldUseTurbopack } from 'next-test-utils'

const isTurbopack = shouldUseTurbopack()

// Each test runs a full create-next-app and (for `pages` templates) an
// install, build, and start cycle. Webpack builds are slower than Turbopack
// and can exceed the default 60-second per-test timeout, so give each matrix
// test a generous timeout.
const PER_TEST_TIMEOUT_MS = 5 * 60 * 1000

// The full matrix takes ~15 minutes to run serially, which makes it one of
// the slowest files in CI. To keep shard times balanced, it's split into one
// `matrix-*.test.ts` entry file per (pagesOrApp, shard) pair, each calling
// this function. The entry files for a given `pagesOrApp` must all use the
// same `totalShards` and cover every `shard` from 1 to `totalShards`, or
// combinations will be silently skipped.
export function runMatrixTests({
  pagesOrApp,
  shard,
  totalShards,
}: {
  pagesOrApp: 'app' | 'pages'
  shard: number
  totalShards: number
}) {
  describe(`CNA options matrix - ${pagesOrApp}`, () => {
    let nextTgzFilename: string

    beforeAll(() => {
      nextTgzFilename = resolveNextTgzFilename()
    })

    const isApp = pagesOrApp === 'app'

    // The `--import-alias` flag doesn't interact with the bundler, so under
    // webpack we only exercise a single variant. Running all 3 variants with
    // webpack pushes the total suite runtime past the 15-minute runner
    // timeout; Turbopack is fast enough to keep the full coverage.
    const importAliasValues = isTurbopack
      ? ['--import-alias=@acme/*', '--import-alias=@/*', '--no-import-alias']
      : ['--import-alias=@/*']

    const allFlagValues = {
      app: [isApp ? '--app' : '--no-app'],
      ts: ['--js', '--ts'],
      importAlias: importAliasValues,
      // doesn't affect if the app builds or not
      // eslint: ['--eslint', '--no-linter'],
      eslint: ['--eslint'],

      // Trading test perf for robustness:
      // srcDir and reactCompiler don't interact so we're testing them together
      // instead of all permutations.
      srcDirAndCompiler: [
        '--src-dir --react-compiler --no-agents-md',
        '--no-src-dir --no-react-compiler --no-agents-md',
      ],
      tailwind: ['--tailwind', '--no-tailwind'],

      // shouldn't affect if the app builds or not
      // packageManager: ['--use-npm', '--use-pnpm', '--use-yarn', '--use-bun'],
    }

    const getCombinations = (items: string[][]): string[][] => {
      if (!items.length) return [[]]
      const [first, ...rest] = items
      const children = getCombinations(rest)
      return first.flatMap((value) =>
        children.map((child) => [...value.split(' '), ...child])
      )
    }

    const flagCombinations = getCombinations(Object.values(allFlagValues))
    // Alternate the assignment direction in each round to distribute
    // Tailwind and React Compiler variants across the shards.
    const testCases = flagCombinations
      .filter((_, index) => {
        const position = index % totalShards
        const reverse = Math.floor(index / totalShards) % 2 === 1
        return (reverse ? totalShards - 1 - position : position) === shard - 1
      })
      .map((flags) => ({
        name: flags.join(' '),
        flags,
      }))

    let id = 0
    it.each(testCases)(
      '$name',
      async ({ flags }) => {
        await useTempDir(async (cwd) => {
          const projectName = `cna-matrix-${pagesOrApp}-${id++}`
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

          // We only run the build/start cycle for `pages` templates here.
          // App Router build verification across the CNA flag matrix is
          // covered by `app.test.ts` (and an internal Next.js bug currently
          // makes `next build` of a freshly-generated App Router CNA project
          // fail when `__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES=true` while
          // prerendering `_global-error`). Restricting `tryNextDev` to
          // `pages` keeps this matrix focused on validating that CNA
          // produces working projects across many flag combinations without
          // duplicating coverage from `app.test.ts`.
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
  })
}
