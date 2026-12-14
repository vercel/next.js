import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { fixture } from './fixture'

describe('inject-instrumentation', () => {
  describe('a project instrumentation file chains after the inject', () => {
    const { next, isNextDeploy } = nextTestSetup({
      files: fixture('inject', {
        'instrumentation.ts': new FileRef(
          join(__dirname, 'fixtures', 'user-file', 'instrumentation.ts')
        ),
      }),
    })

    it('runs the injected registers, then the project register', async () => {
      // Each register sets `instrumentation`, so 'user' means the project
      // file ran last.
      expect(await next.fetch('/node').then((res) => res.json())).toEqual({
        instrumentation: 'user',
        injected: ['first', 'second'],
      })
      expect(await next.fetch('/edge').then((res) => res.json())).toEqual({
        instrumentation: 'user',
        injected: ['first', 'second'],
      })

      if (!isNextDeploy) {
        const nodeRegisters = next.cliOutput.match(
          /\[user-instrumentation\] register nodejs/g
        )
        expect(nodeRegisters).toHaveLength(1)
        expect(next.cliOutput).toContain(
          '[inject-instrumentation] register first nodejs'
        )
      }
    })
  })
})
