import { setupRootParamMetadataRebuild } from '../use-cache-root-param-metadata-rebuild-utils'

// @force-gate turbopack
describe('use-cache-root-param-metadata-rebuild', () => {
  const { next, getDependencies } = setupRootParamMetadataRebuild(__dirname)

  it('updates transitive root param dependencies after a rebuild', async () => {
    expect((await next.build()).exitCode).toBe(0)
    expect(await getDependencies()).toEqual([])

    await next.patchFile(
      'app/[lang]/[countryCode]/helper.ts',
      `import { lang } from 'next/root-params'

export async function getValue() {
  return lang()
}
`,
      async () => {
        expect((await next.build()).exitCode).toBe(0)
        expect(await getDependencies()).toEqual(['lang'])

        await next.patchFile(
          'app/[lang]/[countryCode]/helper.ts',
          `import { countryCode } from 'next/root-params'

export async function getValue() {
  return countryCode()
}
`
        )
        expect((await next.build()).exitCode).toBe(0)
        expect(await getDependencies()).toEqual(['countryCode'])
      }
    )
  })
})
