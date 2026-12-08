import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { step } from './step'

/**
 * Minimal interface for Playwright's Page, structural for the same reason as
 * in `instant()`: it works with any version of playwright, playwright-core, or
 * @playwright/test.
 */
interface PlaywrightPage {
  addInitScript(script: { content: string }): Promise<unknown>
  exposeFunction(
    name: string,
    callback: (shift: SuspenseLayoutShift) => void
  ): Promise<unknown>
  evaluate(expression: string): Promise<unknown>
}

/**
 * A streamed Suspense boundary whose content had a different height than its
 * fallback and moved what follows it.
 */
export type SuspenseLayoutShift = {
  /** The same sentence `experimental.suspenseLayoutShiftWarning` logs. */
  message: string
  /**
   * The component that renders the boundary and the boundary's `name`, such as
   * `<Dashboard> "Reviews"`. The component is known in `next dev` only.
   */
  boundary?: string
  /** The file and line of the boundary, in `next dev`: `app/page.tsx:24`. */
  boundarySource?: string
  /** The fallback's first element, such as `<div.skeleton>`, or its text. */
  fallback: string
  /** The fallback's markup as it was. It is no longer on the page. */
  fallbackHTML?: string
  /** Heights in CSS pixels. */
  fallbackHeight: number
  contentHeight: number
  /** The element that holds the boundary, when it is not the body. */
  parent?: string
  /** The first element of the content that replaced the fallback. */
  content?: string
  /** An element after the boundary and how far it moved, in CSS pixels. */
  movement?: { element: string; by: number }
  /** The browser's layout shift score for the reveal, when it recorded one. */
  score?: number
  /**
   * Set on a summary: how many more boundaries with the same fallback and
   * parent changed height, such as the other rows of a list. The heights are
   * then the smallest, with the largest in the `Max` fields.
   * After ten shifts in full, further boundaries on the page are counted in
   * one summary whose `fallback` is `any fallback`.
   */
  others?: number
  fallbackHeightMax?: number
  contentHeightMax?: number
  /**
   * Set with `includeAllowed`, on a shift the app allows with
   * `data-nextjs-allow-layout-shift`. `allowedReason` is the attribute's value.
   */
  allowed?: true
  allowedReason?: string
}

export type SuspenseLayoutShiftsOptions = {
  /**
   * How long to wait, in milliseconds, for the page to finish streaming after
   * the callback returns. Defaults to 30000.
   */
  timeout?: number
  /**
   * Also return the shifts the app allows with
   * `data-nextjs-allow-layout-shift`, each marked `allowed`. Defaults to
   * false: an allowed shift is a decision, not a finding.
   */
  includeAllowed?: boolean
  /**
   * The application's `distDir`, when it is not `.next`, relative to the
   * current working directory. `next dev` uses it to find the file and line of
   * a boundary in a Client Component.
   */
  distDir?: string
}

const DETECTOR =
  'next/dist/next-devtools/userspace/app/suspense-layout-shift.js'
const BINDING = '__nextSuspenseLayoutShift'
const FALLBACK_HTML_LIMIT = 2000
// A report waits for the browser's score and for its source line, and a
// summary waits for a pause in the boundaries it counts. See the constants in
// the detector.
const REPORT_WAIT_MS = 1500

// The collector of the scope that is running on a page, if any. The binding
// and the init script are installed once per page and stay for its lifetime.
const pages = new WeakMap<
  PlaywrightPage,
  { collect: ((shift: SuspenseLayoutShift) => void) | null }
>()

/**
 * Runs a function and returns the layout shifts that streamed Suspense
 * boundaries caused while it ran: a boundary whose content has a different
 * height than its fallback and moves what follows it.
 *
 * Load the page inside the callback. Only a document that streams in is
 * observed, so navigate with `page.goto()` or `page.reload()`:
 *
 *   const shifts = await suspenseLayoutShifts(page, async () => {
 *     await page.goto('/dashboard')
 *   })
 *   expect(shifts.map((shift) => shift.message)).toEqual([])
 *
 * Works in `next dev` and against a production build, and does not need
 * `experimental.suspenseLayoutShiftWarning`. It runs the detector behind that
 * option, read from the installed `next` package, in the page.
 */
export async function suspenseLayoutShifts(
  page: PlaywrightPage,
  fn: () => Promise<unknown>,
  options?: SuspenseLayoutShiftsOptions
): Promise<SuspenseLayoutShift[]> {
  let state = pages.get(page)
  if (state?.collect) {
    throw new Error(
      'A suspenseLayoutShifts() scope is already active on this page. ' +
        'Nesting suspenseLayoutShifts() calls is not supported. Did you ' +
        'forget to await the previous call?'
    )
  }

  const shifts: SuspenseLayoutShift[] = []
  if (state) {
    state.collect = (shift) => shifts.push(shift)
  } else {
    // Read the detector before touching the page, so a `next` version without
    // it fails with the descriptive error and leaves the page as it was.
    const script = initScript(options)
    const installed = {
      collect: (shift: SuspenseLayoutShift) => shifts.push(shift),
    }
    state = installed
    pages.set(page, installed)
    try {
      await step('Watch Suspense layout shifts', async () => {
        await page.exposeFunction(BINDING, (shift) =>
          installed.collect?.(shift)
        )
        await page.addInitScript({ content: script })
      })
    } catch (error) {
      pages.delete(page)
      throw error
    }
  }

  try {
    await fn()
    await step('Wait for streamed content', () =>
      settled(page, options?.timeout ?? 30_000)
    )
    return options?.includeAllowed
      ? shifts
      : shifts.filter((shift) => !shift.allowed)
  } finally {
    state.collect = null
  }
}

/**
 * Resolves once the document has finished streaming and every boundary whose
 * content arrived has been revealed and reported.
 */
async function settled(page: PlaywrightPage, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout
  // `$~` marks a boundary whose content has arrived and is queued to be
  // revealed. A boundary still marked `$?` once the document has loaded can no
  // longer complete.
  const streaming = `(() => {
    if (document.readyState === 'loading') return true
    const comments = document.createNodeIterator(document, NodeFilter.SHOW_COMMENT)
    for (let node; (node = comments.nextNode()); ) {
      if (node.data === '$~') return true
    }
    return false
  })()`
  for (;;) {
    let busy = true
    try {
      busy = (await page.evaluate(streaming)) === true
    } catch {
      // The page is navigating: its document is not there to ask yet.
    }
    if (!busy) break
    if (Date.now() > deadline) {
      throw new Error(
        `suspenseLayoutShifts(): the page was still streaming after ${timeout}ms. ` +
          'Pass a longer `timeout` if the page needs it.'
      )
    }
    await new Promise((done) => setTimeout(done, 50))
  }
  await new Promise((done) => setTimeout(done, REPORT_WAIT_MS))
}

/**
 * The script that runs the detector in every document the page loads. The
 * detector is the one `next dev` runs for
 * `experimental.suspenseLayoutShiftWarning`, taken from the installed `next`
 * so that it matches the markers of the React version that Next.js ships.
 */
function initScript(options: SuspenseLayoutShiftsOptions | undefined): string {
  const cwd = process.cwd()
  let file: string
  try {
    file = require.resolve(DETECTOR, { paths: [cwd, __dirname] })
  } catch {
    throw new Error(
      'suspenseLayoutShifts() needs a version of `next` that includes ' +
        '`experimental.suspenseLayoutShiftWarning`. Could not find ' +
        `\`${DETECTOR}\` from ${cwd}.`
    )
  }
  const detector = readFileSync(file, 'utf8').replace(
    /^\/\/# sourceMappingURL=.*$/m,
    ''
  )
  // `next dev` keeps its output in a `dev` folder inside the build directory.
  const buildDir = resolve(cwd, options?.distDir ?? '.next')
  const distDir = [join(buildDir, 'dev'), buildDir].find((dir) =>
    existsSync(dir)
  )

  // The detector is a CommonJS module that reads one build-time constant.
  return `(() => {
  if (window.top !== window) return
  const module = { exports: {} }
  ;(function (module, exports, process) {
  ${detector}
  })(module, module.exports, {
    env: { __NEXT_DIST_DIR: ${JSON.stringify(distDir)} },
  })
  const detector = module.exports
  detector.watchSuspenseLayoutShifts((shift, nodes = []) => {
    const label = nodes.findIndex(
      (node) => typeof node === 'string' && node.includes('Fallback')
    )
    const was = label === -1 ? undefined : nodes[label + 1]
    const send = window[${JSON.stringify(BINDING)}]
    if (typeof send !== 'function') return
    send({
      message: detector.formatSuspenseLayoutShift(shift),
      ...shift,
      ...(was instanceof Element
        ? { fallbackHTML: was.outerHTML.slice(0, ${FALLBACK_HTML_LIMIT}) }
        : null),
    })
  }, true)
})()`
}
