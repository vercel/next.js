import { nextTestSetup } from 'e2e-utils'
import { FILES } from './files'
import { readFilesNext, runTest } from './deployment-id.utils'

// Webpack itself isn't deterministic
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'deterministic build - changing deployment id',
  () => {
    describe('standard - .next folder', () => {
      const { next } = nextTestSetup({
        files: {
          ...FILES.standard,
        },
        env: {
          NOW_BUILDER: '1',
        },
        skipStart: true,
        disableAutoSkewProtection: true,
      })

      it('should produce identical build outputs even when changing deployment id', async () => {
        await runTest(next, readFilesNext)
      })
    })
  }
)
