import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { fixture } from './fixture'

describe('inject-instrumentation', () => {
  describe('a project instrumentation file with a compound page extension', () => {
    const { next } = nextTestSetup({
      files: fixture('page-ext', {
        'instrumentation.page.ts': new FileRef(
          join(__dirname, 'fixtures', 'user-file', 'instrumentation.ts')
        ),
      }),
    })

    it('chains instrumentation.page.ts after the inject', async () => {
      expect(await next.fetch('/node').then((res) => res.json())).toEqual({
        instrumentation: 'user',
        injected: ['first', 'second'],
      })
      expect(await next.fetch('/edge').then((res) => res.json())).toEqual({
        instrumentation: 'user',
        injected: ['first', 'second'],
      })
    })
  })
})
