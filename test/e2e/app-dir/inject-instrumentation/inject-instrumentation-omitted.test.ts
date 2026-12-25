import { nextTestSetup } from 'e2e-utils'
import { fixture } from './fixture'

describe('inject-instrumentation', () => {
  describe('no inject and no project file', () => {
    const { next, isNextStart } = nextTestSetup({
      files: fixture('omitted'),
    })

    it('runs no instrumentation', async () => {
      expect(await next.fetch('/node').then((res) => res.json())).toEqual({
        instrumentation: 'none',
        injected: [],
      })
      expect(await next.fetch('/edge').then((res) => res.json())).toEqual({
        instrumentation: 'none',
        injected: [],
      })
    })

    if (isNextStart) {
      it('emits no instrumentation entry', async () => {
        expect(await next.hasFile('.next/server/instrumentation.js')).toBe(
          false
        )
      })
    }
  })
})
