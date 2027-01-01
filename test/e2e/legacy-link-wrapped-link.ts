import { isNextDev, type NextInstance } from 'e2e-utils'
import { waitForNoRedbox } from 'next-test-utils'
import { getContentBetween } from './legacy-link-console-utils'

export function registerWrappedLinkTests(
  next: NextInstance,
  newConsoleOutput: () => string
) {
  describe('Rendering a Client Component that renders <Link>', () => {
    it('does not warn if the child is a synchronous server component', async () => {
      const browser = await next.browser(
        '/validations/rsc-that-renders-client/synchronous'
      )

      if (isNextDev) {
        await waitForNoRedbox(browser)
      } else {
        expect(newConsoleOutput()).toEqual('')
      }
    })

    it('throws an error if the child is an asynchronous server component', async () => {
      const browser = await next.browser(
        '/validations/rsc-that-renders-client/asynchronous'
      )

      if (isNextDev) {
        await expect(browser).toDisplayRedbox(`
           {
             "description": "\`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag.",
             "environmentLabel": null,
             "label": "Runtime Error",
             "source": "app/validations/rsc-that-renders-client/client-link.tsx (7:10) @ ClientLink
           > 7 |   return <Link legacyBehavior passHref {...props} />
               |          ^",
             "stack": [
               "ClientLink app/validations/rsc-that-renders-client/client-link.tsx (7:10)",
               "Page app/validations/rsc-that-renders-client/asynchronous/page.tsx (7:7)",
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

    describe('does not warn or throw if you pass a client component', () => {
      it('with no prefetch config', async () => {
        const browser = await next.browser(
          '/validations/rsc-that-renders-client/client/default'
        )
        if (isNextDev) {
          // FIXME(NAR-876): false positive due to debug info blocking the child
          // await waitForNoRedbox(browser)

          await expect(browser).toDisplayRedbox(`
             {
               "description": "\`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": null,
               "label": "Runtime Error",
               "source": "app/validations/rsc-that-renders-client/client-link.tsx (7:10) @ ClientLink
             > 7 |   return <Link legacyBehavior passHref {...props} />
                 |          ^",
               "stack": [
                 "ClientLink app/validations/rsc-that-renders-client/client-link.tsx (7:10)",
                 "Page app/validations/rsc-that-renders-client/client/default/page.tsx (7:7)",
               ],
             }
            `)
        } else {
          expect(newConsoleOutput()).toEqual('')
        }
      })

      it('with runtime prefetch', async () => {
        const browser = await next.browser(
          '/validations/rsc-that-renders-client/client/runtime'
        )

        if (isNextDev) {
          // FIXME(NAR-876): false positive due to debug info blocking the child
          // await waitForNoRedbox(browser)

          await expect(browser).toDisplayRedbox(`
             {
               "description": "\`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": null,
               "label": "Runtime Error",
               "source": "app/validations/rsc-that-renders-client/client-link.tsx (7:10) @ ClientLink
             > 7 |   return <Link legacyBehavior passHref {...props} />
                 |          ^",
               "stack": [
                 "ClientLink app/validations/rsc-that-renders-client/client-link.tsx (7:10)",
                 "Page app/validations/rsc-that-renders-client/client/runtime/page.tsx (9:7)",
               ],
             }
            `)
        } else {
          expect(newConsoleOutput()).toEqual('')
        }
      })

      it('in dynamic code', async () => {
        const browser = await next.browser(
          '/validations/rsc-that-renders-client/client/dynamic'
        )
        if (isNextDev) {
          await waitForNoRedbox(browser)
        } else {
          expect(newConsoleOutput()).toEqual('')
        }
      })
    })

    describe('does not warn or throw if you pass a server component into a client component', () => {
      it('with no prefetch config', async () => {
        const browser = await next.browser(
          '/validations/rsc-that-renders-client/client-with-rsc-child/default'
        )

        if (isNextDev) {
          // FIXME(NAR-876): false positive due to debug info blocking the child
          // await waitForNoRedbox(browser)

          await expect(browser).toDisplayRedbox(`
             {
               "description": "\`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": null,
               "label": "Runtime Error",
               "source": "app/validations/rsc-that-renders-client/client-link.tsx (7:10) @ ClientLink
             > 7 |   return <Link legacyBehavior passHref {...props} />
                 |          ^",
               "stack": [
                 "ClientLink app/validations/rsc-that-renders-client/client-link.tsx (7:10)",
                 "Page app/validations/rsc-that-renders-client/client-with-rsc-child/default/page.tsx (7:7)",
               ],
             }
            `)
        } else {
          expect(newConsoleOutput()).toEqual('')
        }
      })

      it('with runtime prefetch', async () => {
        const browser = await next.browser(
          '/validations/rsc-that-renders-client/client-with-rsc-child/runtime'
        )

        if (isNextDev) {
          // FIXME(NAR-876): false positive due to debug info blocking the child
          // await waitForNoRedbox(browser)

          await expect(browser).toDisplayRedbox(`
             {
               "description": "\`<Link legacyBehavior>\` received a direct child that is either a Server Component, or JSX that was loaded with React.lazy(). This is not supported. Either remove legacyBehavior, or make the direct child a Client Component that renders the Link's \`<a>\` tag.",
               "environmentLabel": null,
               "label": "Runtime Error",
               "source": "app/validations/rsc-that-renders-client/client-link.tsx (7:10) @ ClientLink
             > 7 |   return <Link legacyBehavior passHref {...props} />
                 |          ^",
               "stack": [
                 "ClientLink app/validations/rsc-that-renders-client/client-link.tsx (7:10)",
                 "Page app/validations/rsc-that-renders-client/client-with-rsc-child/runtime/page.tsx (9:7)",
               ],
             }
            `)
        } else {
          expect(newConsoleOutput()).toEqual('')
        }
      })

      it('in dynamic code', async () => {
        const browser = await next.browser(
          '/validations/rsc-that-renders-client/client-with-rsc-child/dynamic'
        )

        if (isNextDev) {
          await waitForNoRedbox(browser)
        } else {
          expect(newConsoleOutput()).toEqual('')
        }
      })
    })
  })
}
