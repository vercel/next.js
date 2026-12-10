import { setupRootParamMetadataRebuild } from '../use-cache-root-param-metadata-rebuild-utils'

// @force-gate turbopack
describe('use-cache-root-param-metadata-rebuild', () => {
  const { next, getEntry, getWorker, getDependencies } =
    setupRootParamMetadataRebuild(__dirname)

  it('omits root param dependencies by default', async () => {
    await next.patchFile(
      'next.config.ts',
      `export default { cacheComponents: true }`,
      async () => {
        expect((await next.build()).exitCode).toBe(0)
        expect(await getDependencies()).toBeUndefined()
      }
    )
  })

  it('collects root param dependencies in debug-prerender builds', async () => {
    await next.patchFile(
      'app/[lang]/[countryCode]/helper.ts',
      `import { lang } from 'next/root-params'

export async function getValue() {
  return lang()
}
`,
      async () => {
        expect(
          (await next.build({ args: ['--debug-prerender'] })).exitCode
        ).toBe(0)
        expect(await getDependencies()).toEqual(['lang'])
      }
    )
  })

  it('can disable root param collection independently of durability', async () => {
    await next.patchFile(
      'app/[lang]/[countryCode]/helper.ts',
      `import { lang } from 'next/root-params'

export async function getValue() {
  return (await lang()) + ':' + process.env.ROOT_PARAM_METADATA_TEST_VALUE
}
`,
      async () => {
        await next.patchFile(
          'next.config.ts',
          `export default {
  cacheComponents: true,
  experimental: {
    useCacheStaticRootParamTracking: false,
    durableUseCacheEntries: true,
  },
}
`,
          async () => {
            expect((await next.build()).exitCode).toBe(0)
            const entry = await getEntry()
            const worker = await getWorker()
            expect(worker.rootParamDependencies).toBeUndefined()
            const durability = entry.durability[worker.durability]
            expect(durability.codeHash).toEqual(expect.any(String))
            expect(durability.runtimeEnvVarsRead).toContain(
              'ROOT_PARAM_METADATA_TEST_VALUE'
            )
          }
        )
      }
    )
  })
})
