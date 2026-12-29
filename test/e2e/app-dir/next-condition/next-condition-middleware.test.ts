import { FileRef, nextTestSetup } from 'e2e-utils'
import { formatHtmlText, formatMiddlewareOutput } from './next-condition.util'

// Deploy tests are broken with `config.serverExternalPackages`
// @force-gate !deploy
describe('`next-js` Condition - middleware (legacy)', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname + '/fixtures/middleware',
    // copy shared packages over to the test folder. This will override the symlink that currently
    // exists in the fixture with relative paths
    overrideFiles: {
      'sym-linked-packages': new FileRef(__dirname + '/packages'),
    },
    dependencies: require('./fixtures/middleware/package.json').dependencies,
  })

  if (skipped) {
    return
  }

  // Recommended for tests that check HTML. Cheerio is a HTML parser that has a jQuery like API.
  describe('With or Without Cache Components', () => {
    it('should follow the next-js condition from a bundled commonjs package', async () => {
      let cliIndex = next.cliOutput.length
      const $ = await next.render$('/')

      const middlewareOutput = formatMiddlewareOutput(
        next.cliOutput.slice(cliIndex)
      )
      expect(middlewareOutput).toMatchInlineSnapshot(`
       "CJSExportsDefault: {
         default: 'EXPORTS DEFAULT SERVER - Default Export',
         named: 'EXPORTS DEFAULT SERVER - Named Export'
       }
       ExternalCJSExportsDefault: {
         default: 'EXPORTS DEFAULT SERVER - Default Export',
         named: 'EXPORTS DEFAULT SERVER - Named Export'
       }
       ESMExportsDefault: EXPORTS DEFAULT SERVER - Default Export
       ExternalESMExportsDefault: EXPORTS DEFAULT SERVER - Default Export"
      `)

      const text = formatHtmlText($('main').html())
      expect(text).toMatchInlineSnapshot(`"Hello World"`)
    })
  })
})
