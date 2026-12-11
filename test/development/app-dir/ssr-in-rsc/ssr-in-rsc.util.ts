import { join } from 'path'
import { FileRef, isNextDeploy, nextTestSetup } from 'e2e-utils'

export function setupSsrInRsc() {
  const dependencies = isNextDeploy
    ? // `link` is incompatible with the npm version used when this test is deployed
      {
        'internal-pkg': 'file:./internal-pkg',
      }
    : {
        'internal-pkg': 'link:./internal-pkg',
      }
  const { next, isTurbopack } = nextTestSetup({
    files: {
      app: new FileRef(join(__dirname, 'app')),
      'internal-pkg': new FileRef(join(__dirname, 'internal-pkg')),
      'next.config.js': new FileRef(join(__dirname, 'next.config.js')),
    },
    dependencies,
    skipStart: true,
  })

  let isStarted = false
  beforeEach(async () => {
    // FIXME: next-custom-transforms RSC errors are not cleared during dev server livetime so we have to restart
    if (isStarted) {
      await next.stop()
    }
    await next.start()
    isStarted = true
  })

  return { next, isTurbopack }
}
