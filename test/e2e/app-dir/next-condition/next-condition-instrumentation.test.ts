import { FileRef, nextTestSetup } from 'e2e-utils'

// Deploy tests are broken with `config.serverExternalPackages`
// @force-gate !deploy
describe('`next-js` Condition - instrumentation', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname + '/fixtures/instrumentation',
    // copy shared packages over to the test folder. This will override the symlink that currently
    // exists in the fixture with relative paths
    overrideFiles: {
      'sym-linked-packages': new FileRef(__dirname + '/packages'),
    },
    dependencies: require('./fixtures/instrumentation/package.json')
      .dependencies,
  })

  if (skipped) {
    return
  }

  // Recommended for tests that check HTML. Cheerio is a HTML parser that has a jQuery like API.
  describe('With or Without Cache Components', () => {
    it('should not follow the next-js condition inside instrumentation', async () => {
      // We need a request to trigger the server start in start tests
      await next.render$('/')
      const registerOutput = formatRegisterOutput(next.cliOutput)
      expect(registerOutput).toMatchInlineSnapshot(`
         "CJSExportsDefault: {
           default: 'EXPORTS DEFAULT SERVER - Default Export',
           named: 'EXPORTS DEFAULT SERVER - Named Export'
         }
         ExternalCJSExportsDefault: {
           default: 'EXPORTS DEFAULT CLIENT - Default Export',
           named: 'EXPORTS DEFAULT CLIENT - Named Export'
         }
         ESMExportsDefault: EXPORTS DEFAULT SERVER - Default Export
         ExternalESMExportsDefault: EXPORTS DEFAULT CLIENT - Default Export"
        `)
    })
  })
})

function formatRegisterOutput(cliOutput: string) {
  return (
    cliOutput.match(
      /==== REGISTER START ====(.*?)==== REGISTER END ====/s
    )?.[1] ?? ''
  ).trim()
}
