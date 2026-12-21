/* eslint-env jest */
import { createSandbox } from 'development-sandbox'
import { FileRef, nextTestSetup } from 'e2e-utils'
import { getToastErrorCount, retry } from 'next-test-utils'
import path from 'path'
import { outdent } from 'outdent'

describe('ReactRefreshLogBox app', () => {
  const { next } = nextTestSetup({
    files: new FileRef(path.join(__dirname, 'fixtures', 'default-template')),
    skipStart: true,
    patchFileDelay: 1000,
  })

  test('should strip whitespace correctly with newline', async () => {
    await using sandbox = await createSandbox(next)
    const { browser, session } = sandbox

    await session.patch(
      'index.js',
      outdent`
        export default function Page() {
          return (
            <>
              <p>index page</p>

              <a onClick={() => {
                throw new Error('idk')
              }}>
                click me
              </a>
            </>
          )
        }
      `
    )
    await browser.elementByCss('a').click()

    await expect(browser).toDisplayRedbox(
      `"Expected Redbox but found no visible one."`
    )
  })

  it('logbox: anchors links in error messages', async () => {
    await using sandbox = await createSandbox(next)
    const { browser, session } = sandbox

    await session.patch(
      'index.js',
      outdent`
        import { useCallback } from 'react'

        export default function Index() {
          const boom = useCallback(() => {
            throw new Error('end https://nextjs.org')
          }, [])
          return (
            <main>
              <button onClick={boom}>Boom!</button>
            </main>
          )
        }
      `
    )

    await browser.elementByCss('button').click()

    await expect(browser).toDisplayCollapsedRedbox(`
     {
       "description": "end https://nextjs.org",
       "environmentLabel": null,
       "label": "Runtime Error",
       "source": "index.js (5:11) @ Index.useCallback[boom]
     > 5 |     throw new Error('end https://nextjs.org')
         |           ^",
       "stack": [
         "Index.useCallback[boom] index.js (5:11)",
         "button <anonymous>",
         "Index index.js (9:7)",
         "Page app/page.js (4:10)",
       ],
     }
    `)

    expect(
      await session.evaluate(
        () =>
          document
            .querySelector('body nextjs-portal')
            .shadowRoot.querySelectorAll('#nextjs__container_errors_desc a')
            .length
      )
    ).toBe(1)
    expect(
      await session.evaluate(
        () =>
          (
            document
              .querySelector('body nextjs-portal')
              .shadowRoot.querySelector(
                '#nextjs__container_errors_desc a:nth-of-type(1)'
                // TODO(as-any): pre-existing cast, not yet reviewed
                // eslint-disable-next-line @next/internal/no-as-any
              ) as any
          ).href
      )
    ).toMatchInlineSnapshot(`"https://nextjs.org/"`)

    await session.patch(
      'index.js',
      outdent`
        import { useCallback } from 'react'

        export default function Index() {
          const boom = useCallback(() => {
            throw new Error('https://nextjs.org start')
          }, [])
          return (
            <main>
              <button onClick={boom}>Boom!</button>
            </main>
          )
        }
      `
    )

    await browser.elementByCss('button').click()

    await expect(browser).toDisplayRedbox(`
     {
       "description": "https://nextjs.org start",
       "environmentLabel": null,
       "label": "Runtime Error",
       "source": "index.js (5:11) @ Index.useCallback[boom]
     > 5 |     throw new Error('https://nextjs.org start')
         |           ^",
       "stack": [
         "Index.useCallback[boom] index.js (5:11)",
         "button <anonymous>",
         "Index index.js (9:7)",
         "Page app/page.js (4:10)",
       ],
     }
    `)
    expect(
      await session.evaluate(
        () =>
          document
            .querySelector('body nextjs-portal')
            .shadowRoot.querySelectorAll('#nextjs__container_errors_desc a')
            .length
      )
    ).toBe(1)
    expect(
      await session.evaluate(
        () =>
          (
            document
              .querySelector('body nextjs-portal')
              .shadowRoot.querySelector(
                '#nextjs__container_errors_desc a:nth-of-type(1)'
                // TODO(as-any): pre-existing cast, not yet reviewed
                // eslint-disable-next-line @next/internal/no-as-any
              ) as any
          ).href
      )
    ).toMatchInlineSnapshot(`"https://nextjs.org/"`)

    await session.patch(
      'index.js',
      outdent`
        import { useCallback } from 'react'

        export default function Index() {
          const boom = useCallback(() => {
            throw new Error('middle https://nextjs.org end')
          }, [])
          return (
            <main>
              <button onClick={boom}>Boom!</button>
            </main>
          )
        }
      `
    )

    await browser.elementByCss('button').click()

    await expect(browser).toDisplayRedbox(`
     {
       "description": "middle https://nextjs.org end",
       "environmentLabel": null,
       "label": "Runtime Error",
       "source": "index.js (5:11) @ Index.useCallback[boom]
     > 5 |     throw new Error('middle https://nextjs.org end')
         |           ^",
       "stack": [
         "Index.useCallback[boom] index.js (5:11)",
         "button <anonymous>",
         "Index index.js (9:7)",
         "Page app/page.js (4:10)",
       ],
     }
    `)
    expect(
      await session.evaluate(
        () =>
          document
            .querySelector('body nextjs-portal')
            .shadowRoot.querySelectorAll('#nextjs__container_errors_desc a')
            .length
      )
    ).toBe(1)
    expect(
      await session.evaluate(
        () =>
          (
            document
              .querySelector('body nextjs-portal')
              .shadowRoot.querySelector(
                '#nextjs__container_errors_desc a:nth-of-type(1)'
                // TODO(as-any): pre-existing cast, not yet reviewed
                // eslint-disable-next-line @next/internal/no-as-any
              ) as any
          ).href
      )
    ).toMatchInlineSnapshot(`"https://nextjs.org/"`)

    await session.patch(
      'index.js',
      outdent`
        import { useCallback } from 'react'

        export default function Index() {
          const boom = useCallback(() => {
            throw new Error('multiple https://nextjs.org links http://example.com')
          }, [])
          return (
            <main>
              <button onClick={boom}>Boom!</button>
            </main>
          )
        }
      `
    )

    await browser.elementByCss('button').click()

    await expect(browser).toDisplayRedbox(`
     {
       "description": "multiple https://nextjs.org links http://example.com",
       "environmentLabel": null,
       "label": "Runtime Error",
       "source": "index.js (5:11) @ Index.useCallback[boom]
     > 5 |     throw new Error('multiple https://nextjs.org links http://example.com')
         |           ^",
       "stack": [
         "Index.useCallback[boom] index.js (5:11)",
         "button <anonymous>",
         "Index index.js (9:7)",
         "Page app/page.js (4:10)",
       ],
     }
    `)
    expect(
      await session.evaluate(
        () =>
          document
            .querySelector('body nextjs-portal')
            .shadowRoot.querySelectorAll('#nextjs__container_errors_desc a')
            .length
      )
    ).toBe(2)
    expect(
      await session.evaluate(
        () =>
          (
            document
              .querySelector('body nextjs-portal')
              .shadowRoot.querySelector(
                '#nextjs__container_errors_desc a:nth-of-type(1)'
                // TODO(as-any): pre-existing cast, not yet reviewed
                // eslint-disable-next-line @next/internal/no-as-any
              ) as any
          ).href
      )
    ).toMatchInlineSnapshot(`"https://nextjs.org/"`)
    expect(
      await session.evaluate(
        () =>
          (
            document
              .querySelector('body nextjs-portal')
              .shadowRoot.querySelector(
                '#nextjs__container_errors_desc a:nth-of-type(2)'
                // TODO(as-any): pre-existing cast, not yet reviewed
                // eslint-disable-next-line @next/internal/no-as-any
              ) as any
          ).href
      )
    ).toBe('http://example.com/')
  })

  // TODO-APP: Catch errors that happen before useEffect
  test.skip('non-Error errors are handled properly', async () => {
    await using sandbox = await createSandbox(next)
    const { browser, session } = sandbox

    await session.patch(
      'index.js',
      outdent`
        export default () => {
          throw {'a': 1, 'b': 'x'};
          return (
            <div>hello</div>
          )
        }
      `
    )

    await expect(browser).toDisplayRedbox()

    // fix previous error
    await session.patch(
      'index.js',
      outdent`
        export default () => {
          return (
            <div>hello</div>
          )
        }
      `
    )
    await session.waitForNoRedbox()
    await session.patch(
      'index.js',
      outdent`
        class Hello {}

        export default () => {
          throw Hello
          return (
            <div>hello</div>
          )
        }
      `
    )

    await expect(browser).toDisplayRedbox()

    // fix previous error
    await session.patch(
      'index.js',
      outdent`
        export default () => {
          return (
            <div>hello</div>
          )
        }
      `
    )
    await session.waitForNoRedbox()
    await session.patch(
      'index.js',
      outdent`
        export default () => {
          throw "string error"
          return (
            <div>hello</div>
          )
        }
      `
    )

    await expect(browser).toDisplayRedbox()

    // fix previous error
    await session.patch(
      'index.js',
      outdent`
        export default () => {
          return (
            <div>hello</div>
          )
        }
      `
    )
    await session.waitForNoRedbox()
    await session.patch(
      'index.js',
      outdent`
        export default () => {
          throw null
          return (
            <div>hello</div>
          )
        }
      `
    )

    await expect(browser).toDisplayRedbox()
  })

  test('Unhandled errors and rejections opens up in the minimized state', async () => {
    await using sandbox = await createSandbox(next)
    const { session, browser } = sandbox

    const file = outdent`
      export default function Index() {
        //
        setTimeout(() => {
          throw new Error('Unhandled error')
        }, 0)
        setTimeout(() => {
          Promise.reject(new Error('Undhandled rejection'))
        }, 0)
        return (
          <>
            <button
              id="unhandled-error"
              onClick={() => {
                throw new Error('Unhandled error')
              }}
            >
              Unhandled error
            </button>
            <button
              id="unhandled-rejection"
              onClick={() => {
                Promise.reject(new Error('Undhandled rejection'))
              }}
            >
              Unhandled rejection
            </button>
          </>
        )
      }
    `

    await session.patch('index.js', file)

    // Unhandled error and rejection in setTimeout
    await retry(async () => {
      expect(await getToastErrorCount(browser)).toBe(2)
    })

    // Unhandled error in event handler
    await browser.elementById('unhandled-error').click()
    await retry(async () => {
      expect(await getToastErrorCount(browser)).toBe(3)
    })

    // Unhandled rejection in event handler
    await browser.elementById('unhandled-rejection').click()
    await retry(async () => {
      expect(await getToastErrorCount(browser)).toBe(4)
    })
    await session.waitForNoRedbox()

    // Add Component error
    await session.patch(
      'index.js',
      file.replace(
        '//',
        "if (typeof window !== 'undefined') throw new Error('Component error')"
      )
    )

    // Render error should "win" and show up in fullscreen
    await expect(browser).toDisplayRedbox(`
     {
       "description": "Component error",
       "environmentLabel": null,
       "label": "Runtime Error",
       "source": "index.js (2:44) @ Index
     > 2 |   if (typeof window !== 'undefined') throw new Error('Component error')
         |                                            ^",
       "stack": [
         "Index index.js (2:44)",
         "Page app/page.js (4:10)",
       ],
     }
    `)
  })
})
