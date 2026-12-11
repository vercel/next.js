import { readFileSync } from 'fs'
import { join } from 'path'

// The warning reads markup and fields that React and Next.js treat as
// implementation details. Each one is written down here with a string that
// must still be in the React build Next.js ships, or in Next.js itself. When a
// React upgrade fails one of these, the detail has changed or moved: read what
// replaced it and update `suspense-layout-shift.ts` with the entry.
const compiled = (file: string) =>
  readFileSync(join(__dirname, '../../../compiled', file), 'utf8')

const fizz = 'react-dom/cjs/react-dom-server.node.development.js'
const client = 'react-dom/cjs/react-dom-client.development.js'

const assumptions: {
  assumes: string
  usedFor: string
  source: () => string
  includes: string
}[] = [
  {
    assumes: 'a pending boundary opens with a `$?` comment',
    usedFor: 'finding a boundary whose fallback is showing',
    source: () => compiled(fizz),
    includes: '\\x3c!--$?--\\x3e<template id="',
  },
  {
    assumes: 'a boundary closes with a `/$` comment',
    usedFor: 'measuring what is between the two comments',
    source: () => compiled(fizz),
    includes: '"\\x3c!--/$--\\x3e"',
  },
  {
    assumes: 'a boundary whose content arrived is marked `$~` until revealed',
    usedFor: 'measuring the fallback once and not on every change',
    source: () => compiled(fizz),
    includes: 'data="$~"',
  },
  {
    assumes: 'a revealed boundary opens with a `$` comment',
    usedFor: 'knowing the content is in place',
    source: () => compiled(fizz),
    includes: '"\\x3c!--$--\\x3e"',
  },
  {
    assumes: 'a host node carries its fiber under a `__reactFiber$` key',
    usedFor: 'going from the revealed content to its boundary',
    source: () => compiled(client),
    includes: 'internalInstanceKey = "__reactFiber$" + randomKey',
  },
  {
    assumes: 'a Suspense fiber has tag 13',
    usedFor: 'recognising the boundary among the fibers above an element',
    source: () => compiled(client),
    includes: 'case 13:\n          return "Suspense";',
  },
  {
    assumes: 'a development fiber records who rendered it as `_debugOwner`',
    usedFor: 'naming the component that renders the boundary',
    source: () => compiled(client),
    includes: '_debugOwner',
  },
  {
    assumes:
      'a JSX call site is a stack whose first frame is `react-stack-top-frame`',
    usedFor: 'skipping React’s own frames to the line the boundary is on',
    source: () => compiled('react/cjs/react-jsx-dev-runtime.development.js'),
    includes: '"react-stack-top-frame"',
  },
  {
    assumes:
      'a Server Component’s call site sits between `fakeJSXCallSite` and `react_stack_bottom_frame`',
    usedFor: 'the line of a boundary that a Server Component renders',
    source: () =>
      compiled(
        'react-server-dom-turbopack/cjs/react-server-dom-turbopack-client.browser.development.js'
      ),
    includes: 'function fakeJSXCallSite',
  },
  {
    assumes: 'a loading file’s boundary is rendered by `LoadingBoundary`',
    usedFor: 'saying that the boundary is the route’s loading file',
    source: () =>
      readFileSync(
        join(__dirname, '../../../client/components/layout-router.tsx'),
        'utf8'
      ),
    includes: 'function LoadingBoundary(',
  },
]

describe('what the Suspense layout shift warning assumes', () => {
  it.each(assumptions)('$assumes', ({ source, includes }) => {
    expect(source()).toContain(includes)
  })
})

// `suspenseLayoutShifts()` in `@next/playwright` reads this module's compiled
// file from the installed `next` and runs it in a test's page. What it relies
// on is written down here, so that a change to the module that would break the
// helper fails next to the module.
const detector = () =>
  readFileSync(join(__dirname, 'suspense-layout-shift.ts'), 'utf8')
const helper = () =>
  readFileSync(
    join(
      __dirname,
      '../../../../../next-playwright/src/suspense-layout-shifts.ts'
    ),
    'utf8'
  )

describe('what suspenseLayoutShifts() in @next/playwright assumes', () => {
  it('the module is at the path the helper reads', () => {
    expect(helper()).toContain(
      "'next/dist/next-devtools/userspace/app/suspense-layout-shift.js'"
    )
    expect(__filename).toContain(
      join('next-devtools', 'userspace', 'app', 'suspense-layout-shift.test.ts')
    )
  })

  it('the module exports the watcher and the formatter by these names', () => {
    expect(detector()).toContain('export function watchSuspenseLayoutShifts(')
    expect(detector()).toContain('export function formatSuspenseLayoutShift(')
    expect(helper()).toContain('detector.watchSuspenseLayoutShifts(')
    expect(helper()).toContain('detector.formatSuspenseLayoutShift(')
  })

  it('the module runs on its own: no imports, and one build-time constant', () => {
    expect(detector()).not.toMatch(/^import |\brequire\(/m)
    expect(detector().match(/process\.env\.\w+/g)).toEqual([
      'process.env.__NEXT_DIST_DIR',
    ])
  })

  it('the fallback element follows a label that says Fallback', () => {
    expect(detector()).toContain(
      "['\\nFallback (no longer on the page):', was]"
    )
  })
})
