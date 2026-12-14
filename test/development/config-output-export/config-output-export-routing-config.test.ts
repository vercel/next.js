import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { reactDependencies } from '../config-output-export-test-utils'

describe('config-output-export', () => {
  describe('when hasNextSupport = false', () => {
    describe('"rewrites" config', () => {
      const { next } = nextTestSetup({
        files: __dirname,
        dependencies: reactDependencies,
        overrideFiles: {
          'next.config.js': `module.exports = ${JSON.stringify({
            output: 'export',
            rewrites: [{ source: '/from', destination: '/to' }],
          })}`,
        },
      })

      it('should error with "rewrites" config', async () => {
        await retry(async () => {
          expect(next.cliOutput).toContain(
            'Specified "rewrites" will not automatically work with "output: export".'
          )
        })
      })
    })

    describe('"redirects" config', () => {
      const { next } = nextTestSetup({
        files: __dirname,
        dependencies: reactDependencies,
        overrideFiles: {
          'next.config.js': `module.exports = ${JSON.stringify({
            output: 'export',
            redirects: [
              { source: '/from', destination: '/to', permanent: true },
            ],
          })}`,
        },
      })

      it('should error with "redirects" config', async () => {
        await retry(async () => {
          expect(next.cliOutput).toContain(
            'Specified "redirects" will not automatically work with "output: export".'
          )
        })
      })
    })

    describe('"headers" config', () => {
      const { next } = nextTestSetup({
        files: __dirname,
        dependencies: reactDependencies,
        overrideFiles: {
          'next.config.js': `module.exports = ${JSON.stringify({
            output: 'export',
            headers: [
              {
                source: '/foo',
                headers: [{ key: 'x-foo', value: 'val' }],
              },
            ],
          })}`,
        },
      })

      it('should error with "headers" config', async () => {
        await retry(async () => {
          expect(next.cliOutput).toContain(
            'Specified "headers" will not automatically work with "output: export".'
          )
        })
      })
    })
  })
})

describe('config-output-export with hasNextSupport', () => {
  describe('"rewrites" config', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      env: { NOW_BUILDER: '1' },
      overrideFiles: {
        'next.config.js': `module.exports = ${JSON.stringify({
          output: 'export',
          rewrites: [{ source: '/from', destination: '/to' }],
        })}`,
      },
    })

    it('should not error with "rewrites" config', async () => {
      expect(next.cliOutput).not.toContain(
        'Specified "rewrites" will not automatically work with "output: export".'
      )
    })
  })

  describe('"redirects" config', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      env: { NOW_BUILDER: '1' },
      overrideFiles: {
        'next.config.js': `module.exports = ${JSON.stringify({
          output: 'export',
          redirects: [{ source: '/from', destination: '/to', permanent: true }],
        })}`,
      },
    })

    it('should not error with "redirects" config', async () => {
      expect(next.cliOutput).not.toContain(
        'Specified "redirects" will not automatically work with "output: export".'
      )
    })
  })

  describe('"headers" config', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      env: { NOW_BUILDER: '1' },
      overrideFiles: {
        'next.config.js': `module.exports = ${JSON.stringify({
          output: 'export',
          headers: [
            {
              source: '/foo',
              headers: [{ key: 'x-foo', value: 'val' }],
            },
          ],
        })}`,
      },
    })

    it('should not error with "headers" config', async () => {
      expect(next.cliOutput).not.toContain(
        'Specified "headers" will not automatically work with "output: export".'
      )
    })
  })
})
