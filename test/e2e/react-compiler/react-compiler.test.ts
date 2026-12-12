import { isReact18, nextTestSetup, FileRef, isNextDeploy } from 'e2e-utils'
import { waitForRedbox, shouldUseTurbopack, retry } from 'next-test-utils'
import { join } from 'path'
import stripAnsi from 'strip-ansi'

function normalizeCodeLocInfo(str) {
  return (
    str &&
    str.replace(/^ +(?:at|in) ([\S]+)[^\n]*/gm, function (m, name) {
      const dot = name.lastIndexOf('.')
      if (dot !== -1) {
        name = name.slice(dot + 1)
      }
      return '    at ' + name + (/\d/.test(m) ? ' (**)' : '')
    })
  )
}

// TODO(deploy-test-completion): Remove this suite from the deploy manifest.
// It was excluded as a known deploy failure without a documented root cause.
describe.each(['default', 'babelrc', 'rust'] as const)(
  'react-compiler %s',
  (variant) => {
    if (variant === 'rust' && !shouldUseTurbopack()) {
      it.skip('rust react-compiler requires Turbopack', () => {})
      return
    }

    const dependencies = isNextDeploy
      ? // `link` is incompatible with the npm version used when this test is deployed
        {
          'reference-library': 'file:./reference-library',
        }
      : {
          'reference-library': 'link:./reference-library',
        }
    const { next, isNextDev, isTurbopack } = nextTestSetup({
      files:
        variant === 'babelrc'
          ? __dirname
          : {
              app: new FileRef(join(__dirname, 'app')),
              pages: new FileRef(join(__dirname, 'pages')),
              'next.config.js':
                variant === 'rust'
                  ? `
                      /** @type {import('next').NextConfig} */
                      module.exports = {
                        reactCompiler: true,
                        experimental: { turbopackRustReactCompiler: true },
                        reactProductionProfiling: true,
                      }
                    `
                  : new FileRef(join(__dirname, 'next.config.js')),
              'reference-library': new FileRef(
                join(__dirname, 'reference-library')
              ),
            },
      // TODO: set only config instead once bundlers are consistent
      buildArgs: ['--profile'],
      dependencies: {
        'babel-plugin-react-compiler': '0.0.0-experimental-3fde738-20250918',
        // For React versions below 19, need to install react-compiler-runtime.
        // https://react.dev/reference/react-compiler/target#targeting-react-17-or-18
        ...(isReact18 ? { 'react-compiler-runtime': 'latest' } : {}),
        ...dependencies,
      },
    })

    it('should memoize Components', async () => {
      const browser = await next.browser('/')

      expect(await browser.eval('window.staticChildRenders')).toEqual(1)
      expect(
        await browser.elementByCss('[data-testid="parent-commits"]').text()
      ).toEqual('Parent commits: 1')

      await browser.elementByCss('button').click()
      await browser.elementByCss('button').click()
      await browser.elementByCss('button').click()

      expect(await browser.eval('window.staticChildRenders')).toEqual(1)
      expect(
        await browser.elementByCss('[data-testid="parent-commits"]').text()
      ).toEqual('Parent commits: 4')
    })

    it('should memoize Pages Router Components', async () => {
      const browser = await next.browser('/pages-router')

      expect(await browser.eval('window.staticChildRenders')).toEqual(1)
      expect(
        await browser.elementByCss('[data-testid="parent-commits"]').text()
      ).toEqual('Parent commits: 1')

      await browser.elementByCss('button').click()
      await browser.elementByCss('button').click()
      await browser.elementByCss('button').click()

      expect(await browser.eval('window.staticChildRenders')).toEqual(1)
      expect(
        await browser.elementByCss('[data-testid="parent-commits"]').text()
      ).toEqual('Parent commits: 4')
    })

    it('should render correct values for value blocks inside try/catch', async () => {
      const browser = await next.browser('/try-catch')

      const expectedByStep = [
        {
          'logical-and': 'first',
          'not-compiled-control': 'first',
          'logical-or': 'fallback',
          'throw-in-logical': 'false',
          'optional-chain': 'ok',
        },
        {
          'logical-and': 'false',
          'not-compiled-control': 'false',
          'logical-or': 'primary',
          'throw-in-logical': 'caught: thrown in try',
          'optional-chain': 'caught: getter threw',
        },
        {
          'logical-and': 'second',
          'not-compiled-control': 'second',
          'logical-or': 'other',
          'throw-in-logical': 'false',
          'optional-chain': 'undefined',
        },
      ]

      // Cycle through every step twice so cached values have to be invalidated
      // and recomputed, including when returning to a previously seen input.
      for (let step = 0; step < expectedByStep.length * 2; step++) {
        await retry(async () => {
          expect(
            await browser.elementByCss('[data-testid="step"]').text()
          ).toBe(String(step))
        })
        const expected = expectedByStep[step % expectedByStep.length]
        const actual: Record<string, string> = {}
        for (const id of Object.keys(expected)) {
          actual[id] = await browser
            .elementByCss(`[data-testid="${id}"]`)
            .text()
        }
        expect({ step, ...actual }).toEqual({ step, ...expected })
        await browser.elementByCss('button').click()
      }

      const staticRenders = JSON.parse(
        await browser.eval('JSON.stringify(window.tryCatchStaticRenders)')
      )
      // The `'use no memo'` control proves the detector: without compilation the
      // static child re-renders on every step.
      expect(staticRenders['not-compiled-control']).toBeGreaterThan(1)
      // Compiled probes memoize the static child, so it renders only once.
      // The pinned Babel plugin bails out on value blocks inside try/catch, so
      // only the Rust port is expected to memoize these probes. The rendered
      // values above must be correct either way.
      if (variant === 'rust') {
        expect(staticRenders).toMatchObject({
          'logical-and': 1,
          'logical-or': 1,
          'throw-in-logical': 1,
          'optional-chain': 1,
        })
      }
    })

    it('should work with a library that uses the react-server condition', async () => {
      const outputIndex = next.cliOutput.length
      await next.render('/library-react-server')

      const cliOutput = stripAnsi(next.cliOutput.slice(outputIndex))
      expect(cliOutput).not.toMatch(/error/)
    })

    it('should work with a library using use client', async () => {
      const outputIndex = next.cliOutput.length
      await next.render('/library-client')

      const cliOutput = stripAnsi(next.cliOutput.slice(outputIndex))
      expect(cliOutput).not.toMatch(/error/)
    })

    // TODO: The Rust port of the React Compiler does not yet implement the
    // `Page[useEffect()]` naming heuristic that the Babel plugin applies, so the
    // memoized temporaries surface as `t0`, `t1`, … in stack frames.
    //
    // Re-enable once `nextjs_react_compiler` learns to set debug names on generated
    // expressions.
    const it_ = variant === 'rust' ? it.skip : it
    it_('should name functions in dev', async () => {
      const browser = await next.browser('/function-naming')
      await browser.waitForElementByCss(
        '[data-testid="call-frame"][aria-busy="false"]',
        5000
      )

      const callFrame = await browser
        .elementByCss('[data-testid="call-frame"]')
        .text()
      const devFunctionName =
        variant === 'babelrc' && !isTurbopack
          ? // next/babel transpiles away arrow functions defeating the React Compiler naming
            // TODO: Does Webpack or Turbopack get the Babel config right?
            'PageUseEffect'
          : // expected naming heuristic from React Compiler. This may change in future.
            // Just make sure this is the heuristic from the React Compiler not something else.
            'Page[useEffect()]'
      if (isNextDev) {
        await expect(browser).toDisplayCollapsedRedbox(`
         {
           "description": "test-top-frame",
           "environmentLabel": null,
           "label": "Console Error",
           "source": "app/function-naming/page.tsx (8:19) @ ${devFunctionName}
         >  8 |     const error = new Error('test-top-frame')
              |                   ^",
           "stack": [
             "${devFunctionName} app/function-naming/page.tsx (8:19)",
           ],
         }
        `)
        // We care more about the sourcemapped frame in the Redbox.
        // This assertion is only here to show that the negative assertion below is valid.
        expect(normalizeCodeLocInfo(callFrame)).toEqual(
          `    at ${devFunctionName} (**)`
        )
      } else {
        expect(normalizeCodeLocInfo(callFrame)).not.toEqual(
          `    at ${devFunctionName} (**)`
        )
      }
    })

    it('throws if the React Compiler is used in a React Server environment', async () => {
      const outputIndex = next.cliOutput.length
      const browser = await next.browser('/library-missing-react-server')

      const cliOutput = normalizeCodeLocInfo(
        stripAnsi(next.cliOutput.slice(outputIndex))
      )
      if (isNextDev) {
        // TODO(NDX-663): Unhelpful error message.
        // Should say that the library should have a react-server entrypoint that doesn't use the React Compiler.
        expect(cliOutput).toContain(
          "⨯ TypeError: Cannot read properties of undefined (reading 'H')" +
            // location not important. Just that this is the only frame.
            // TODO: Stack should start at product code. Possible React limitation.
            '\n    at Container (**)' +
            // Will just point to original file location
            '\n  2 |'
        )

        await waitForRedbox(browser)
      }
    })
  }
)
