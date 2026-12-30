/* eslint-env jest */
import { createSandbox } from 'development-sandbox'
import { FileRef, nextTestSetup } from 'e2e-utils'
import path from 'path'
import { outdent } from 'outdent'

describe('ReactRefreshLogBox app', () => {
  const { next, isTurbopack, isRspack } = nextTestSetup({
    files: new FileRef(path.join(__dirname, 'fixtures', 'default-template')),
    skipStart: true,
    patchFileDelay: 1000,
  })

  test('Call stack for client error', async () => {
    await using sandbox = await createSandbox(
      next,
      new Map([
        [
          'app/page.js',
          outdent`
            'use client'
            export default function Page() {
              if (typeof window !== 'undefined') {
                throw new Error('Client error')
              }
              return null
            }
          `,
        ],
      ])
    )
    const { browser } = sandbox

    await expect(browser).toDisplayRedbox(`
     {
       "description": "Client error",
       "environmentLabel": null,
       "label": "Runtime Error",
       "source": "app/page.js (4:11) @ Page
     > 4 |     throw new Error('Client error')
         |           ^",
       "stack": [
         "Page app/page.js (4:11)",
       ],
     }
    `)
  })

  test('Call stack for server error', async () => {
    await using sandbox = await createSandbox(
      next,
      new Map([
        [
          'app/page.js',
          outdent`
      export default function Page() {
        throw new Error('Server error')
      }
    `,
        ],
      ])
    )
    const { browser } = sandbox

    await expect(browser).toDisplayRedbox(`
     {
       "description": "Server error",
       "environmentLabel": "Server",
       "label": "Runtime Error",
       "source": "app/page.js (2:9) @ Page
     > 2 |   throw new Error('Server error')
         |         ^",
       "stack": [
         "Page app/page.js (2:9)",
       ],
     }
    `)
  })

  test('should hide unrelated frames in stack trace with unknown anonymous calls', async () => {
    await using sandbox = await createSandbox(
      next,
      new Map([
        [
          'app/page.js',
          outdent`
          export default function Page() {
            try {
              (function() {
                throw new Error("This is an error from an anonymous function");
              })();
            } catch (e) {
              throw e
            }
          }
        `,
        ],
      ])
    )
    const { browser } = sandbox

    // TODO(veil): Turbopack uses correct name
    // TODO(veil): Column of 2nd frame should be 7
    await expect(browser).toDisplayRedbox(`
      {
        "description": "This is an error from an anonymous function",
        "environmentLabel": "Server",
        "label": "Runtime Error",
        "source": "app/page.js (4:13) @ ${isTurbopack ? '<anonymous>' : 'eval'}
      > 4 |       throw new Error("This is an error from an anonymous function");
          |             ^",
        "stack": [
          "${isTurbopack ? '<anonymous>' : 'eval'} app/page.js (4:13)",
          "Page app/page.js (5:6)",
        ],
      }
    `)
  })

  it('should hide unrelated frames in stack trace with nodejs internal calls', async () => {
    await using sandbox = await createSandbox(
      next,
      new Map([
        [
          'app/page.js',
          // Node.js will throw an error about the invalid URL since this is a server component
          outdent`
          export default function Page() {
            new URL("/", "invalid");
          }`,
        ],
      ])
    )
    const { browser } = sandbox

    await expect(browser).toDisplayRedbox(`
     {
       "description": "Invalid URL",
       "environmentLabel": "Server",
       "label": "Runtime TypeError",
       "source": "app/page.js (2:3) @ Page
     > 2 |   new URL("/", "invalid");
         |   ^",
       "stack": [
         "Page app/page.js (2:3)",
       ],
     }
    `)
  })

  test('should collapse bundler internal stack frames', async () => {
    await using sandbox = await createSandbox(
      next,
      new Map([
        [
          'app/utils.ts',
          `throw new Error('utils error')
export function foo(){}
          `,
        ],
        [
          'app/page.js',
          `"use client";
import { foo } from "./utils";

export default function Home() {
  foo();
  return "hello";
}`,
        ],
      ])
    )

    const { browser } = sandbox

    if (isTurbopack) {
      // FIXME: display the sourcemapped stack frames
      await expect(browser).toDisplayRedbox(`
       {
         "description": "utils error",
         "environmentLabel": null,
         "label": "Runtime Error",
         "source": "app/utils.ts (1:7) @ module evaluation
       > 1 | throw new Error('utils error')
           |       ^",
         "stack": [
           "module evaluation app/utils.ts (1:7)",
           "module evaluation app/page.js (2:1)",
         ],
       }
      `)
    } else if (isRspack) {
      await expect(browser).toDisplayRedbox(`
       {
         "description": "utils error",
         "environmentLabel": null,
         "label": "Runtime Error",
         "source": "app/utils.ts (1:7) @ eval
       > 1 | throw new Error('utils error')
           |       ^",
         "stack": [
           "eval app/utils.ts (1:7)",
           "<FIXME-next-dist-dir>",
           "<FIXME-next-dist-dir>",
           "<FIXME-next-dist-dir>",
           "eval ./app/page.js",
           "<FIXME-next-dist-dir>",
           "<FIXME-next-dist-dir>",
           "<FIXME-next-dist-dir>",
         ],
       }
      `)
    } else {
      // FIXME: Webpack stack frames are not source mapped
      await expect(browser).toDisplayRedbox(`
       [
         {
           "description": "utils error",
           "environmentLabel": null,
           "label": "Runtime Error",
           "source": "app/utils.ts (1:7) @ eval
       > 1 | throw new Error('utils error')
           |       ^",
           "stack": [
             "eval app/utils.ts (1:7)",
             "<FIXME-next-dist-dir>",
             "eval ./app/page.js",
             "<FIXME-next-dist-dir>",
           ],
         },
         {
           "description": "utils error",
           "environmentLabel": null,
           "label": "Runtime Error",
           "source": "app/utils.ts (1:7) @ eval
       > 1 | throw new Error('utils error')
           |       ^",
           "stack": [
             "eval app/utils.ts (1:7)",
             "<FIXME-next-dist-dir>",
             "eval ./app/page.js",
             "<FIXME-next-dist-dir>",
           ],
         },
       ]
      `)
    }
  })
})
