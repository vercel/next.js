import { nextTestSetup } from 'e2e-utils'
import path from 'path'
import { getTreeView } from './build-output-tree-view.util'

describe('build-output-tree-view', () => {
  describe('with only a few static routes', () => {
    const { next } = nextTestSetup({
      files: path.join(__dirname, 'fixtures/minimal-static'),
      skipStart: true,
      env: {
        __NEXT_PRIVATE_DETERMINISTIC_BUILD_OUTPUT: '1',
      },
    })

    beforeAll(() => next.build())

    it('should show info about prerendered routes in a compact tree view', async () => {
      expect(getTreeView(next.cliOutput)).toMatchInlineSnapshot(`
       "Route (app)
       ┌ ○ /
       └ ○ /_not-found

       Route (pages)
       ─ ○ /static

       ○  (Static)  prerendered as static content"
      `)
    })
  })
})
