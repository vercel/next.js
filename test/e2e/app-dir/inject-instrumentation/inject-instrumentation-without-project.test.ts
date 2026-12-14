import { nextTestSetup } from 'e2e-utils'
import { fixture } from './fixture'

describe('inject-instrumentation', () => {
  describe('instrumentationInject without a project file', () => {
    const { next, isNextStart } = nextTestSetup({
      files: fixture('inject'),
    })

    it('runs every injected register in Node.js, in order', async () => {
      expect(await next.fetch('/node').then((res) => res.json())).toEqual({
        instrumentation: 'inject',
        injected: ['first', 'second'],
      })
    })

    it('runs every injected register in the Edge runtime, in order', async () => {
      expect(await next.fetch('/edge').then((res) => res.json())).toEqual({
        instrumentation: 'inject',
        injected: ['first', 'second'],
      })
    })

    if (isNextStart) {
      it('emits the instrumentation entry', async () => {
        expect(await next.hasFile('.next/server/instrumentation.js')).toBe(true)
      })
    }
  })
})
