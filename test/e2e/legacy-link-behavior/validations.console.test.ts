import { isNextDev } from 'e2e-utils'
import { getContentBetween, setupConsole } from '../legacy-link-console-utils'
import { registerWrappedLinkTests } from '../legacy-link-wrapped-link'
import { waitForNoRedbox } from 'next-test-utils'
import { getDeterministicOutput } from '../app-dir/cache-components-errors/utils'

const partialPrefetching = !!process.env.__NEXT_PARTIAL_PREFETCHING

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('Validations for <Link legacyBehavior>', () => {
  const { next, newConsoleOutput, isTurbopack, isRspack } =
    setupConsole(__dirname)

  describe('When rendering from a Server Component', () => {
    describe('Rendering <Link> directly', () => {
      it('warns if the child is a synchronous server component', async () => {
        const browser = await next.browser(
          '/validations/rsc-that-renders-link/synchronous'
        )

        if (isNextDev) {
          await expect(browser).toDisplayCollapsedRedbox(`
           [
             {
               "description": "Using a Server Component as a direct child of \`<Link legacyBehavior>\` is not supported. If you need legacyBehavior, wrap your Server Component in a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": "Prerender",
               "label": "Console Error",
               "source": "app/validations/rsc-that-renders-link/synchronous/page.tsx (7:7) @ Page
           >  7 |       <Link href="/about" legacyBehavior>
                |       ^",
               "stack": [
                 "Page app/validations/rsc-that-renders-link/synchronous/page.tsx (7:7)",
               ],
             },
             {
               "description": "\`legacyBehavior\` is deprecated and will be removed in a future release. A codemod is available to upgrade your components:

           npx @next/codemod@latest new-link .

           Learn more: https://nextjs.org/docs/app/building-your-application/upgrading/codemods#remove-a-tags-from-link-components",
               "environmentLabel": null,
               "label": "Console Error",
               "source": "app/validations/rsc-that-renders-link/synchronous/page.tsx (7:7) @ Page
           >  7 |       <Link href="/about" legacyBehavior>
                |       ^",
               "stack": [
                 "Page app/validations/rsc-that-renders-link/synchronous/page.tsx (7:7)",
               ],
             },
           ]
          `)
        } else {
          if (partialPrefetching) {
            // In Partial Prefetching, we do a second render to produce the embedded
            // runtime prefetch stream, which results in a second log.
            expect(
              getDeterministicOutput(newConsoleOutput(), { isMinified: true })
            ).toMatchInlineSnapshot(`
             "Using a Server Component as a direct child of \`<Link legacyBehavior>\` is not supported. If you need legacyBehavior, wrap your Server Component in a Client Component that renders the Link's \`<a>\` tag.
             Using a Server Component as a direct child of \`<Link legacyBehavior>\` is not supported. If you need legacyBehavior, wrap your Server Component in a Client Component that renders the Link's \`<a>\` tag."
            `)
          } else {
            expect(
              getDeterministicOutput(newConsoleOutput(), { isMinified: true })
            ).toMatchInlineSnapshot(
              `"Using a Server Component as a direct child of \`<Link legacyBehavior>\` is not supported. If you need legacyBehavior, wrap your Server Component in a Client Component that renders the Link's \`<a>\` tag."`
            )
          }
        }
      })

      it('warns and throws an error if the child is an asynchronous server component', async () => {
        const browser = await next.browser(
          '/validations/rsc-that-renders-link/asynchronous'
        )

        if (isNextDev) {
          await expect(browser).toDisplayRedbox(`
           [
             {
               "description": "Using a Server Component as a direct child of \`<Link legacyBehavior>\` is not supported. If you need legacyBehavior, wrap your Server Component in a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": "Prerender",
               "label": "Console Error",
               "source": "app/validations/rsc-that-renders-link/asynchronous/page.tsx (7:7) @ Page
           >  7 |       <Link href="/about" legacyBehavior>
                |       ^",
               "stack": [
                 "Page app/validations/rsc-that-renders-link/asynchronous/page.tsx (7:7)",
               ],
             },
             {
               "description": "\`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": null,
               "label": "Runtime Error",
               "source": "app/validations/rsc-that-renders-link/asynchronous/page.tsx (7:7) @ Page
           >  7 |       <Link href="/about" legacyBehavior>
                |       ^",
               "stack": [
                 "Page app/validations/rsc-that-renders-link/asynchronous/page.tsx (7:7)",
               ],
             },
           ]
          `)
        } else {
          const output = getContentBetween({
            input: newConsoleOutput(),
            endContent: '   at',
          })

          expect(output).toMatchInlineSnapshot(`
           "Using a Server Component as a direct child of \`<Link legacyBehavior>\` is not supported. If you need legacyBehavior, wrap your Server Component in a Client Component that renders the Link's \`<a>\` tag.
           ⨯ Error: \`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag."
          `)
        }
      })

      describe('does not warn or throw if you pass a client component', () => {
        it('with no prefetch config', async () => {
          const browser = await next.browser(
            '/validations/rsc-that-renders-link/client/default'
          )
          if (isNextDev) {
            // FIXME(NAR-876): false positive due to debug info blocking the child
            // await waitForNoRedbox(browser)

            await expect(browser).toDisplayRedbox(`
             {
               "description": "\`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": null,
               "label": "Runtime Error",
               "source": "app/validations/rsc-that-renders-link/client/default/page.tsx (7:7) @ Page
             >  7 |       <Link href="/about" legacyBehavior passHref>
                  |       ^",
               "stack": [
                 "Page app/validations/rsc-that-renders-link/client/default/page.tsx (7:7)",
               ],
             }
            `)
          } else {
            expect(newConsoleOutput()).toEqual('')
          }
        })

        it('with runtime prefetch', async () => {
          const browser = await next.browser(
            '/validations/rsc-that-renders-link/client/runtime'
          )

          if (isNextDev) {
            // FIXME(NAR-876): false positive due to debug info blocking the child
            // await waitForNoRedbox(browser)

            await expect(browser).toDisplayRedbox(`
             {
               "description": "\`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": null,
               "label": "Runtime Error",
               "source": "app/validations/rsc-that-renders-link/client/runtime/page.tsx (9:7) @ Page
             >  9 |       <Link href="/about" legacyBehavior passHref>
                  |       ^",
               "stack": [
                 "Page app/validations/rsc-that-renders-link/client/runtime/page.tsx (9:7)",
               ],
             }
            `)
          } else {
            expect(newConsoleOutput()).toEqual('')
          }
        })

        it('in dynamic code', async () => {
          const browser = await next.browser(
            '/validations/rsc-that-renders-link/client/dynamic'
          )
          if (isNextDev) {
            await waitForNoRedbox(browser)
          } else {
            expect(newConsoleOutput()).toEqual('')
          }
        })
      })

      it('does not warn or throw if you pass a server component into a client component', async () => {
        const browser = await next.browser(
          '/validations/rsc-that-renders-link/client-with-rsc-child'
        )

        if (isNextDev) {
          await waitForNoRedbox(browser)
        } else {
          expect(newConsoleOutput()).toEqual('')
        }
      })

      it('warns if the child is a lazy component', async () => {
        const browser = await next.browser(
          '/validations/rsc-that-renders-link/lazy'
        )

        if (isNextDev) {
          await expect(browser).toDisplayRedbox(`
           [
             {
               "description": "Using a Lazy Component as a direct child of \`<Link legacyBehavior>\` from a Server Component is not supported. If you need legacyBehavior, wrap your Lazy Component in a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": "Prerender",
               "label": "Console Error",
               "source": "app/validations/rsc-that-renders-link/lazy/page.tsx (9:7) @ Page
           >  9 |       <Link href="/about" legacyBehavior passHref>
                |       ^",
               "stack": [
                 "Page app/validations/rsc-that-renders-link/lazy/page.tsx (9:7)",
               ],
             },
             {
               "description": "\`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": null,
               "label": "Runtime Error",
               "source": "app/validations/rsc-that-renders-link/lazy/page.tsx (9:7) @ Page
           >  9 |       <Link href="/about" legacyBehavior passHref>
                |       ^",
               "stack": [
                 "Page app/validations/rsc-that-renders-link/lazy/page.tsx (9:7)",
               ],
             },
           ]
          `)
        } else {
          const output = getContentBetween({
            input: newConsoleOutput(),
            endContent: '   at',
          })
          expect(output).toMatchInlineSnapshot(`
           "Using a Lazy Component as a direct child of \`<Link legacyBehavior>\` from a Server Component is not supported. If you need legacyBehavior, wrap your Lazy Component in a Client Component that renders the Link's \`<a>\` tag.
           ⨯ Error: \`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag."
          `)
        }
      })
    })

    // Webpack dev runs the wrapped-link cases in a separate worker.
    if (!isNextDev || isTurbopack || isRspack) {
      registerWrappedLinkTests(next, newConsoleOutput)
    }
  })

  describe('When rendering from a Client Component', () => {
    it('errors if there are no children', async () => {
      const browser = await next.browser('/validations/client/missing-child')

      if (isNextDev) {
        await expect(browser).toDisplayRedbox(`
         {
           "description": "No children were passed to <Link> with \`href\` of \`/about\` but one child is required https://nextjs.org/docs/messages/link-no-children",
           "environmentLabel": null,
           "label": "Runtime Error",
           "source": "app/validations/client/missing-child/page.tsx (6:10) @ Page
         > 6 |   return <Link href="/about" legacyBehavior></Link>
             |          ^",
           "stack": [
             "Page app/validations/client/missing-child/page.tsx (6:10)",
           ],
         }
        `)
      } else {
        const output = getContentBetween({
          input: newConsoleOutput(),
          endContent: '   at',
        })

        expect(output).toMatchInlineSnapshot(
          `"⨯ Error: React.Children.only expected to receive a single React element child."`
        )
      }
    })

    it('errors if there are multiple children', async () => {
      const browser = await next.browser(
        '/validations/client/multiple-children'
      )

      if (isNextDev) {
        await expect(browser).toDisplayRedbox(`
         {
           "description": "Multiple children were passed to <Link> with \`href\` of \`/about\` but only one child is supported https://nextjs.org/docs/messages/link-multiple-children 
         Open your browser's console to view the Component stack trace.",
           "environmentLabel": null,
           "label": "Runtime Error",
           "source": "app/validations/client/multiple-children/page.tsx (7:5) @ Page
         >  7 |     <Link href="/about" legacyBehavior>
              |     ^",
           "stack": [
             "Page app/validations/client/multiple-children/page.tsx (7:5)",
           ],
         }
        `)
      } else {
        const output = getContentBetween({
          input: newConsoleOutput(),
          endContent: '   at',
        })

        expect(output).toMatchInlineSnapshot(
          `"⨯ Error: React.Children.only expected to receive a single React element child."`
        )
      }
    })

    it('does not warn or throw if you pass a child component', async () => {
      const browser = await next.browser('/validations/client/child-component')

      if (isNextDev) {
        await waitForNoRedbox(browser)
      } else {
        expect(newConsoleOutput()).toEqual('')
      }
    })

    it('warns and throws an error if the child is lazy JSX', async () => {
      const browser = await next.browser('/validations/client/lazy-jsx')

      if (isNextDev) {
        await expect(browser).toDisplayRedbox(`
         {
           "description": "\`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag.",
           "environmentLabel": null,
           "label": "Runtime Error",
           "source": "app/validations/client/lazy-jsx/page.tsx (9:7) @ Page
         >  9 |       <Link href="/about" legacyBehavior passHref>
              |       ^",
           "stack": [
             "Page app/validations/client/lazy-jsx/page.tsx (9:7)",
           ],
         }
        `)
      } else {
        const output = getContentBetween({
          input: newConsoleOutput(),
          endContent: '   at',
        })

        expect(output).toMatchInlineSnapshot(
          `"⨯ Error: \`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag."`
        )
      }
    })
  })
})
