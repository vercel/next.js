import { retry } from 'next-test-utils'
import { describeCase } from './instrumentation-hook.util'

describe('Instrumentation Hook', () => {
  describeCase('with-esm-import', ({ next }) => {
    it('with-esm-import should run the instrumentation hook', async () => {
      const result = await next.render('/')
      expect(result).toContain('Page instrumentationFinished=nodejs')
    })
  })

  describeCase('with-middleware', ({ next }) => {
    it('with-middleware should run the instrumentation hook', async () => {
      const result = await next.fetch('/')
      expect(result.headers.get('My-Custom-Header')).toBe(
        'instrumentationFinished=edge'
      )
      expect(await result.text()).toContain(
        'Page Node instrumentationFinished=nodejs'
      )
    })
  })

  describeCase('with-node-middleware', ({ next }) => {
    it('with-node-middleware should run the instrumentation hook', async () => {
      const result = await next.fetch('/')
      expect(result.headers.get('My-Custom-Header')).toBe(
        'instrumentationFinished=nodejs'
      )
      expect(await result.text()).toContain(
        'Page Node instrumentationFinished=nodejs'
      )
    })
  })

  describeCase('prefer-src', ({ next }) => {
    it('prefer-src should use the src/instrumentation.js hook', async () => {
      await check(() => next.cliOutput, /instrumentation hook on nodejs/)
    })
  })

  describeCase('general', ({ next, isNextDev }) => {
    it('should not overlap with a instrumentation page', async () => {
      const page = await next.render('/instrumentation')
      expect(page).toContain('Hello')
    })

    if (isNextDev) {
      // TODO: Implement handling for changing the instrument file.
      it.skip('should reload the server when the instrumentation hook changes', async () => {
        await next.render('/')
        await next.patchFile(
          './instrumentation.js',
          `export function register() {console.log('toast')}`
        )
        await retry(() => expect(next.cliOutput).toContain('toast'))
        await next.renameFile(
          './instrumentation.js',
          './instrumentation.js.bak'
        )
        await retry(() =>
          expect(next.cliOutput).toContain(
            'The instrumentation file has been removed'
          )
        )
        await next.patchFile(
          './instrumentation.js.bak',
          `export function register() {console.log('bread')}`
        )
        await next.renameFile(
          './instrumentation.js.bak',
          './instrumentation.js'
        )
        await retry(() => {
          expect(next.cliOutput).toContain('The instrumentation file was added')
          expect(next.cliOutput).toContain('bread')
        })
      })
    }
  })
})
