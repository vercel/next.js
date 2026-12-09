import { nextTestSetup } from 'e2e-utils'
import type { NextAdapter } from 'next'

type StaticFileOutput = Parameters<
  NonNullable<NextAdapter['onBuildComplete']>
>[0]['outputs']['staticFiles'][number]

// Immutable static files are only supported with Turbopack.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'emit-file-immutable-assets',
  () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
      disableAutoSkewProtection: true,
    })

    it('does not mark non-immutable loader-emitted files as immutable in adapter outputs across builds', async () => {
      // Build 1: loader emits static/media/emitted.txt with "v1"
      const build1 = await next.build()
      expect(build1.exitCode).toBe(0)

      const staticFiles1: StaticFileOutput[] = await next.readJSON(
        'build-complete.json'
      )
      const emitted1 = staticFiles1.find(
        (f) => f.pathname === '/_next/static/media/emitted.txt'
      )
      expect(emitted1).toBeDefined()

      // Build 2: edit source so the same unhashed path gets different content ("v2").
      // An immutable asset must never change content at the same pathname across builds.
      let emitted2: StaticFileOutput | undefined
      await next.patchFile('fixtures/data.emit', 'v2\n', async () => {
        const build2 = await next.build()
        expect(build2.exitCode).toBe(0)

        const staticFiles2: StaticFileOutput[] = await next.readJSON(
          'build-complete.json'
        )
        emitted2 = staticFiles2.find(
          (f) => f.pathname === '/_next/static/media/emitted.txt'
        )
        expect(emitted2).toBeDefined()
      })

      // Without excluding loader-emitted files from immutable-static-hashes.json,
      // both builds report an immutableHash for /_next/static/media/emitted.txt
      // with two different hashes at the same pathname.
      expect({
        build1Hash: emitted1?.immutableHash,
        build2Hash: emitted2?.immutableHash,
      }).toEqual({
        build1Hash: undefined,
        build2Hash: undefined,
      })
    })

    it('serves non-immutable loader-emitted files with ?dpl= query param', async () => {
      await next.start()
      try {
        const res = await next.fetch(
          '/_next/static/media/emitted.txt?dpl=test-deployment-id'
        )
        expect(res.status).toBe(200)
        expect(await res.text()).toBe('v1\n')
      } finally {
        await next.stop()
      }
    })
  }
)
