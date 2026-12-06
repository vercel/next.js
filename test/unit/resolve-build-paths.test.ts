import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  parseBuildPathsInput,
  resolveBuildPaths,
} from 'next/dist/lib/resolve-build-paths'

const PRODUCT = '/[locale]/(shop)/products/[id]/page.tsx'
const OTHER = '/other/page.tsx'
const DOCS = '/docs/[...slug]/page.tsx'
const SHOP = '/shop/[[...slug]]/page.tsx'

const FILES = [
  'src/app/layout.tsx',
  `src/app${PRODUCT}`,
  `src/app${OTHER}`,
  `src/app${DOCS}`,
  `src/app${SHOP}`,
]

describe('resolveBuildPaths', () => {
  let projectDir: string

  beforeAll(async () => {
    projectDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'resolve-build-paths-')
    )
    for (const file of FILES) {
      const filePath = path.join(projectDir, file)
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
      await fs.promises.writeFile(filePath, 'export default function () {}')
    }
  })

  afterAll(async () => {
    await fs.promises.rm(projectDir, { recursive: true, force: true })
  })

  async function resolveAppPaths(input: string) {
    const { appPaths, pagePaths } = await resolveBuildPaths(
      parseBuildPathsInput(input),
      projectDir,
      ['tsx', 'ts', 'jsx', 'js']
    )
    expect(pagePaths).toEqual([])
    return appPaths
  }

  it('selects an explicit path with dynamic segments and a route group', async () => {
    expect(
      await resolveAppPaths('src/app/[locale]/(shop)/products/[id]/page.tsx')
    ).toEqual([PRODUCT])
  })

  it('selects an explicit path with dynamic segments without the src/ prefix', async () => {
    expect(
      await resolveAppPaths('app/[locale]/(shop)/products/[id]/page.tsx')
    ).toEqual([PRODUCT])
  })

  it('selects catch-all and optional catch-all paths', async () => {
    expect(await resolveAppPaths('app/docs/[...slug]/page.tsx')).toEqual([DOCS])
    expect(await resolveAppPaths('app/shop/[[...slug]]/page.tsx')).toEqual([
      SHOP,
    ])
  })

  it('selects paths with a glob combined with dynamic segments', async () => {
    expect(await resolveAppPaths('src/app/**/[id]/page.tsx')).toEqual([PRODUCT])
    expect(await resolveAppPaths('app/[locale]/**/page.tsx')).toEqual([PRODUCT])
    expect(await resolveAppPaths('app/**/page.tsx')).toEqual(
      [PRODUCT, OTHER, DOCS, SHOP].sort()
    )
  })

  it('selects every path of a comma-separated list', async () => {
    expect(
      await resolveAppPaths(
        'app/[locale]/(shop)/products/[id]/page.tsx,app/other/page.tsx'
      )
    ).toEqual([PRODUCT, OTHER].sort())
  })

  it('excludes negated paths with dynamic segments', async () => {
    expect(
      await resolveAppPaths(
        'app/**/page.tsx,!app/[locale]/(shop)/products/[id]/page.tsx,!app/docs/[...slug]/page.tsx'
      )
    ).toEqual([OTHER, SHOP].sort())
  })

  if (process.platform === 'win32') {
    it('treats backslashes as path separators on Windows', async () => {
      expect(
        await resolveAppPaths(
          'src\\app\\[locale]\\(shop)\\products\\[id]\\page.tsx'
        )
      ).toEqual([PRODUCT])
      expect(
        await resolveAppPaths(
          'app\\**\\page.tsx,!app\\[locale]\\(shop)\\products\\[id]\\page.tsx'
        )
      ).toEqual([OTHER, DOCS, SHOP].sort())
    })
  } else {
    it('treats backslash-escaped brackets as literal brackets', async () => {
      expect(
        await resolveAppPaths(
          'src/app/\\[locale\\]/(shop)/products/\\[id\\]/page.tsx'
        )
      ).toEqual([PRODUCT])
      expect(
        await resolveAppPaths('app/shop/\\[\\[...slug\\]\\]/page.tsx')
      ).toEqual([SHOP])
      expect(
        await resolveAppPaths(
          'app/**/page.tsx,!app/\\[locale\\]/(shop)/products/\\[id\\]/page.tsx'
        )
      ).toEqual([OTHER, DOCS, SHOP].sort())
    })
  }
})
