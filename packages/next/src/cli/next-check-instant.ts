import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import type { Browser } from './next-check-browser'

type Frame = {
  methodName: string
  file: string
  line1: number
  column1: number
}

type Waiting = {
  /** What stands in for the content until then: the text of the fallback. */
  fallback: string
  /** What it waited for, longest first. Empty when React recorded nothing. */
  on: {
    /** The function or API that was awaited, such as `getNotes` or `cookies`. */
    name: string
    ms: number
    /** Where it was awaited, as `file:line`. */
    source?: string
  }[]
}

export type Instant = {
  /** The page the navigation started on. `null`: the path was loaded. */
  from: string | null
  /** Whether the click changed anything on screen before the data was there. */
  changed: boolean
  /** The text of the shell: what is on screen before anything that waits. */
  shell: string
  /** A picture of the shell, relative to the working directory. */
  screenshot: string
  waiting: Waiting[]
}

type Recorded = Omit<Waiting, 'on'> & {
  on: (Omit<Waiting['on'][0], 'source'> & { stack: Frame[] })[]
}

/**
 * Follows a link to a page the way a visitor does and stops at the shell, what
 * is there right after the click. Then lets the rest in, to see what it waited
 * for. `undefined` when the page is not rendered by the App Router.
 */
export async function checkInstant(
  browser: Browser,
  url: URL,
  from: URL,
  screenshotDir: string
): Promise<Instant | undefined> {
  const page = await browser.openPage({ width: 1280, height: 800 })
  const shell = () =>
    page.evaluate<string | null>('window.__nextCheckInstant.shell()')
  try {
    await page.addScript(`(${trackWaiting})()`)
    const navigates = from.href !== url.href
    if (!navigates) await page.hold(url.hostname)
    await page.navigate(from)
    await page.settled()
    let before: string | null | undefined
    if (navigates) {
      before = await shell()
      if (before === null) return undefined
      await page.hold(url.hostname)
      await page.evaluate(
        `window.__nextCheckInstant.go(${JSON.stringify(url.pathname + url.search)})`
      )
      await page.settled()
    }
    const text = await shell()
    if (text === null) return undefined
    const changed = text !== before
    const file = path.join(
      screenshotDir,
      `${(url.pathname + url.search).replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '') || 'index'}.png`
    )
    await mkdir(screenshotDir, { recursive: true })
    await writeFile(file, await page.screenshot())
    await page.release()
    await page.settled()
    const recorded = await page.evaluate<Recorded[]>(
      `window.__nextCheckInstant.waited(${!changed})`
    )
    return {
      from: navigates ? from.pathname + from.search : null,
      changed,
      shell: text,
      screenshot: path.relative(process.cwd(), file),
      waiting: await Promise.all(
        recorded.map(async ({ fallback, on }) => ({
          fallback,
          on: await Promise.all(
            on.map(async ({ stack, ...awaited }) => {
              const source = await sourceOf(stack, url)
              return { ...awaited, ...(source && { source }) }
            })
          ),
        }))
      ),
    }
  } finally {
    await page.dispose()
  }
}

/** The first frame in the application's own code, as the dev server maps it. */
async function sourceOf(
  frames: Frame[],
  devServerUrl: URL
): Promise<string | undefined> {
  if (frames.length === 0) return undefined
  try {
    const response = await fetch(
      new URL('/__nextjs_original-stack-frames', devServerUrl),
      {
        method: 'POST',
        body: JSON.stringify({
          frames: frames.map((frame) => ({ ...frame, arguments: [] })),
          isServer: true,
          isEdgeServer: false,
          isAppDirectory: true,
        }),
        signal: AbortSignal.timeout(5000),
      }
    )
    if (!response.ok) return undefined
    const mapped: {
      value?: {
        originalStackFrame?: {
          file: string | null
          line1: number | null
          ignored: boolean
        } | null
      }
    }[] = await response.json()
    for (const { value } of mapped) {
      const frame = value?.originalStackFrame
      if (frame?.file && !frame.ignored) {
        return `${frame.file.replace(/^\.\//, '')}:${frame.line1}`
      }
    }
  } catch {
    // The names say enough without it.
  }
  return undefined
}

const SHELL_LINES = 12

export function describeInstant(
  { from, changed, shell, screenshot, waiting }: Instant,
  target: string
): { summary: string; lines: string[] } {
  const when = from === null ? 'as it loads' : `at a click on ${from}`
  const waits = waiting.flatMap(({ fallback, on: [longest] }) =>
    longest
      ? `${fallback ? `"${fallback}"` : changed ? 'A part with no text' : 'It'} waits for ${longest.name}, ${longest.ms} ms${longest.source ? ` (${longest.source})` : ''}`
      : []
  )
  if (!changed) {
    // React keeps what a boundary shows when only its props change.
    const samePage = from?.split('?')[0] === target.split('?')[0]
    return {
      summary: `nothing changes on screen ${when} until the data is there`,
      lines: [
        ...waits,
        samePage
          ? 'The <Suspense> boundary keeps its old content: give it a key that changes with the search params, or show the pending state with useLinkStatus.'
          : 'Put what waits in <Suspense> with a fallback, or cache it with "use cache".',
      ],
    }
  }
  if (waiting.length === 0) {
    return { summary: `the whole page is there ${when}`, lines: [] }
  }
  const lines = shell.split('\n')
  return {
    summary: `the shell, what is there ${when}:`,
    lines: [
      ...(shell ? lines.slice(0, SHELL_LINES) : ['(no text)']).map(
        (line) => `| ${line}`
      ),
      ...(lines.length > SHELL_LINES
        ? [`| … ${lines.length - SHELL_LINES} more lines`]
        : []),
      `Screenshot: ${screenshot}`,
      ...waits,
    ],
  }
}

/** Runs in the page, before its own scripts. */
function trackWaiting() {
  // What React keeps on a fiber in development.
  type Info = {
    awaited?: {
      name: string
      start: number
      end: number
      stack?: unknown[][]
    }
    stack?: unknown[][]
  }
  type Fiber = {
    tag: number
    type: any
    child: Fiber | null
    sibling: Fiber | null
    alternate: Fiber | null
    memoizedState: unknown
    stateNode: any
    _debugOwner?: any
    _debugInfo?: Info[] | null
  }
  const SUSPENSE = 13
  const HOST_TEXT = 6
  // Boundaries of Next.js itself, around the metadata.
  const INTERNAL = /^(Next\.|__next|Metadata|ViewportWrapper)/

  const root = (): Fiber | null => {
    const key = Object.keys(document).find((name) =>
      name.startsWith('__reactContainer$')
    )
    if (!key) return null
    const container = document as unknown as Record<
      string,
      { stateNode: { current: Fiber } }
    >
    return container[key].stateNode.current
  }
  const ownerOf = (fiber: Fiber): string | null => {
    const owner = fiber._debugOwner
    return owner?.name ?? owner?.type?.displayName ?? owner?.type?.name ?? null
  }
  const clean = (text: string) => text.replace(/\s+/g, ' ').trim()

  function textOf(fiber: Fiber | null): string {
    let text = ''
    for (let each = fiber; each; each = each.sibling) {
      if (each.tag === HOST_TEXT) text += ` ${each.stateNode?.nodeValue ?? ''}`
      // A host element with a single string child has no fiber for the text.
      else if (typeof each.type === 'string' && !each.child)
        text += ` ${each.stateNode?.textContent ?? ''}`
      else text += textOf(each.child)
    }
    return text
  }

  let pending: { fiber: Fiber; fallback: string }[] = []

  function shell() {
    if (!root()) return null
    pending = []
    const visit = (fiber: Fiber | null) => {
      for (let each = fiber; each; each = each.sibling) {
        if (each.tag === SUSPENSE && each.memoizedState) {
          const boundary = ownerOf(each)
          if (!boundary || !INTERNAL.test(boundary)) {
            const fallback = clean(textOf(each.child?.sibling?.child ?? null))
            pending.push({
              fiber: each,
              fallback:
                fallback.length > 40 ? `${fallback.slice(0, 39)}…` : fallback,
            })
          }
          // What is inside waits for the same thing or is not there yet.
          continue
        }
        visit(each.child)
      }
    }
    visit(root())
    return document.body.innerText
      .split('\n')
      .map(clean)
      .filter(Boolean)
      .join('\n')
  }

  /** `anywhere`: also what was waited for outside of a boundary. */
  function waited(anywhere: boolean) {
    const found = new Map(
      pending.map((entry) => [entry.fiber, new Map<string, any>()] as const)
    )
    const visit = (fiber: Fiber | null, inside: Map<string, any> | null) => {
      for (let each = fiber; each; each = each.sibling) {
        const here =
          found.get(each) ??
          (each.alternate ? found.get(each.alternate) : undefined) ??
          inside
        for (const { awaited, stack } of here ? (each._debugInfo ?? []) : []) {
          if (!awaited || /^rsc stream$/i.test(awaited.name)) continue
          const ms = Math.round(awaited.end - awaited.start)
          if (ms < (here!.get(awaited.name)?.ms ?? 1)) continue
          here!.set(awaited.name, {
            name: awaited.name || 'a promise',
            ms,
            stack: (stack ?? awaited.stack ?? [])
              .slice(0, 5)
              .map(([methodName, file, line1, column1]) => ({
                methodName,
                file,
                line1,
                column1,
              })),
          })
        }
        visit(each.child, here)
      }
    }
    const outside = new Map<string, any>()
    visit(root(), anywhere ? outside : null)
    const longest = (on: Map<string, any>) =>
      [...on.values()].sort((a, b) => b.ms - a.ms).slice(0, 3)
    return [
      ...pending.map(({ fiber, fallback }) => ({
        fallback,
        on: longest(found.get(fiber)!),
      })),
      ...(outside.size > 0 ? [{ fallback: '', on: longest(outside) }] : []),
    ]
  }

  /** Clicks a link to `target` when there is one, as it may prefetch. */
  function go(target: string) {
    const link = [...document.querySelectorAll('a')].find(
      ({ href }) => href === new URL(target, location.href).href
    )
    if (link) link.click()
    else {
      const { next } = window as unknown as {
        next: { router: { push(href: string): void } }
      }
      next.router.push(target)
    }
  }

  Object.assign(window, { __nextCheckInstant: { shell, waited, go } })
}
