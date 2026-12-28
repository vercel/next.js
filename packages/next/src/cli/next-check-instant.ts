import { ownFrames, type Frame } from './next-check-source'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { formatDuration } from '../shared/lib/format-duration'
import type { Browser } from './next-check-browser'

type Waiting = {
  /** The start of the text that came in its place. */
  content: string
  /** What stands in for the content until then: the text of the fallback. */
  fallback: string
  /** How long, from the first thing it waited for to the last. */
  ms: number
  /** What it waited for, longest first. Empty when React recorded nothing. */
  on: {
    /** The function or API that was awaited, such as `getNotes` or `cookies`. */
    name: string
    ms: number
    /** Where it was awaited, as `file:line`. */
    source?: string
    /** The component that led there, when that is in another file. */
    caller?: string
  }[]
}

export type Instant = {
  /** The page the navigation started on. `null`: the path was loaded. */
  from: string | null
  /** Whether that page links to it. Otherwise the router was sent there. */
  link: boolean
  /** Whether the click changed anything on screen before the data was there. */
  changed: boolean
  /** The text of the shell: what is on screen before anything that waits. */
  shell: string
  /** A picture of the shell, relative to the working directory. */
  screenshot: string
  waiting: Waiting[]
  /**
   * The URL data that keeps what comes after it out of what a link prefetches.
   * Absent when that is not why something comes later.
   */
  notPrefetched?: string[]
  /**
   * Text that came later although nothing waited on the server: what the
   * browser fetched, or put there in an effect. Absent when there was none.
   */
  later?: string[]
  /**
   * Set when nothing of the page is on screen until its data is there. That is
   * an error, unless a layout or page that is opened exports `instant = false`.
   */
  blocking?: 'blocks' | 'opted out'
  /**
   * The same for the way back: a click on the link that the page has to the one
   * the navigation started on. Absent when there is no such link, and when that
   * navigation is shown for another page of this run.
   */
  back?: Instant
}

type Recorded = Omit<Waiting, 'on'> & {
  /** Whether the fallback already had the text that came in its place. */
  same: boolean
  on: (Omit<Waiting['on'][0], 'source' | 'caller'> & { stack: Frame[] })[]
}

/**
 * Follows a link to a page the way a visitor does and stops at the shell, what
 * is there right after the click. Then lets the rest in, to see what it waited
 * for. `undefined` when the page is not rendered by the App Router.
 *
 * The click is made on the first page of `sources` that links to it. When none
 * does, a page that this one links to can link back, as a navigation bar does.
 * Otherwise the router is sent there from the first one that can be left for it.
 */
export async function checkInstant(
  browser: Browser,
  url: URL,
  sources: URL[],
  /** `sources` is the page that was asked for: no other is looked at. */
  named: boolean,
  /** Whether a link prefetches only what does not depend on its URL. */
  partialPrefetching: boolean,
  screenshotDir: string,
  /** Only by a link: `undefined` when none of `sources` has one. */
  back = false
): Promise<Instant | undefined> {
  const page = await browser.openPage({ width: 1280, height: 800 })
  const shell = () =>
    page.evaluate<string | null>('window.__nextCheckInstant.shell()')
  try {
    await page.addScript(`(${trackWaiting})()`)
    const target = JSON.stringify(url.pathname + url.search)
    let from: URL | undefined
    let link = false
    let quiet = true
    // Where a page ends up counts: it can send its visitor on, such as `/` to a
    // sign-in, and there is nothing to click when that is the target. Another
    // origin has no link to it and is not told about it.
    const open = async (source: URL) => {
      await page.navigate(source)
      quiet = await page.settled(LOOK_TIMEOUT_MS)
      const at = new URL(await page.evaluate<string>('location.href'))
      return at.origin === url.origin && placeOf(at) !== placeOf(url)
        ? at
        : undefined
    }
    let opened: URL | undefined
    const findLink = async (candidates: URL[]) => {
      for (const candidate of candidates) {
        if (link || placeOf(candidate) === placeOf(url)) continue
        const at = await open(candidate)
        opened = candidate
        if (!at) continue
        from ??= at
        link = await page.evaluate<boolean>(
          `window.__nextCheckInstant.links(${target})`
        )
        if (link) from = at
      }
    }
    await findLink(sources)
    if (back && !link) return undefined
    if (!link && !named) {
      await page.navigate(url)
      await page.settled(LOOK_TIMEOUT_MS)
      opened = url
      const linked = await page.evaluate<string[]>(
        `window.__nextCheckInstant.linked(${LINKED_PAGES})`
      )
      // The page is the one that answers, and may be another origin's by now.
      await findLink(
        linked
          .filter((href) => URL.canParse(href))
          .map((href) => new URL(href))
          .filter(
            ({ protocol, origin }) =>
              protocol === url.protocol && origin === url.origin
          )
      )
    }
    // The page to leave from is not the last one that was looked at.
    if (from && !link && opened && placeOf(opened) !== placeOf(from))
      from = await open(from)
    let navigates = from !== undefined
    // What the link prefetches has to be there before the click.
    if (navigates && !quiet) await page.settled()
    let before: string | null | undefined
    if (!navigates) {
      await page.hold(url.hostname)
      await page.navigate(url)
      await page.settled()
    } else {
      before = await shell()
      if (before === null) return undefined
      await page.hold(url.hostname)
      // The page can have left for another origin since.
      const went = await page.evaluate<boolean>(
        `location.origin === ${JSON.stringify(url.origin)} && (window.__nextCheckInstant.go(${target}), true)`
      )
      if (!went) {
        navigates = false
        before = undefined
        await page.navigate(url)
      }
      await page.settled()
    }
    const text = await shell()
    if (text === null) return undefined
    const changed = text !== before
    const blank =
      text === '' &&
      !(await page.evaluate<boolean>('window.__nextCheckInstant.painted()'))
    const usable = () =>
      page.evaluate<number>('window.__nextCheckInstant.usable()')
    const usableAtOnce = await usable()
    const file = path.join(
      screenshotDir,
      `${(url.pathname + url.search).replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '') || 'index'}${back ? '-back' : ''}.png`
    )
    await mkdir(screenshotDir, { recursive: true })
    await writeFile(file, await page.screenshot())
    await page.release()
    await page.settled()
    let recorded = await page.evaluate<Recorded[]>(
      `location.origin === ${JSON.stringify(url.origin)} ? window.__nextCheckInstant.waited(${!changed}) : []`
    )
    const end = await shell()
    // A fallback can already show what comes in its place. Nothing comes later
    // then, unless the fallback was there with its controls disabled.
    if (usableAtOnce === (await usable())) {
      recorded = end === text ? [] : recorded.filter(({ same }) => !same)
    }
    const unnamed = recorded.find(({ content }) => !content)
    let later =
      end !== null && (recorded.length === 0 || unnamed)
        ? cameLater(text, end)
        : []
    // Other search params on the page that is open keep it on screen.
    const blocks =
      end !== text && (blank || (!changed && from?.pathname !== url.pathname))
    const optedOut =
      blocks &&
      (await page.evaluate<boolean>('window.__nextCheckInstant.optsOut()'))
    if (unnamed) {
      // What came is on screen, and the part it came in could not be told.
      unnamed.content = later.join(' ').slice(0, 80)
      later = []
    }
    const urlData = navigates
      ? (partialPrefetching
          ? ['searchParams', 'params']
          : ['searchParams']
        ).filter((name) =>
          recorded.some(({ on }) => on.some((each) => each.name === name))
        )
      : []
    return {
      from: navigates && from ? from.pathname + from.search : null,
      link: navigates && link,
      changed: changed || end === text,
      shell: text,
      screenshot: path.relative(process.cwd(), file),
      ...(blocks && {
        blocking: optedOut ? ('opted out' as const) : ('blocks' as const),
      }),
      ...(later.length > 0 && { later }),
      ...(urlData.length > 0 && { notPrefetched: urlData }),
      waiting: await Promise.all(
        recorded.map(async ({ content, fallback, ms, on }) => ({
          content,
          fallback,
          ms,
          on: await Promise.all(
            on.map(async ({ stack, ...awaited }) => {
              return { ...awaited, ...(await sourceOf(stack, url)) }
            })
          ),
        }))
      ),
    }
  } finally {
    await page.dispose()
  }
}

/** A page without what a redirect may add or drop: the final slash. */
const placeOf = ({ pathname, search }: URL) =>
  pathname.replace(/(.)\/$/, '$1') + search

/** The lines of `end` that `shell` has not, a clock or a counter aside. */
function cameLater(shell: string, end: string): string[] {
  const withoutNumbers = (line: string) => line.replace(/\d+/g, '0')
  const there = new Set(shell.split('\n').map(withoutNumbers))
  return end.split('\n').filter((line) => !there.has(withoutNumbers(line)))
}

/** The first and last frame in the application's own code, as mapped. */
async function sourceOf(
  frames: Frame[],
  devServerUrl: URL
): Promise<{ source?: string; caller?: string }> {
  const own = await ownFrames(frames, devServerUrl, true)
  const [first] = own
  const last = own[own.length - 1]
  return {
    ...(first && { source: `${first.file}:${first.line}` }),
    ...(last &&
      last.file !== first.file && { caller: `${last.file}:${last.line}` }),
  }
}

const GUIDES = 'https://nextjs.org/docs/app/guides'
const SHELL_LINES = 12
/** How many parts, and how many things they wait for, are printed. */
const LATER_PARTS = 3
/** How many of the pages a page links to are looked at for a link back. */
const LINKED_PAGES = 3
/** A page that never comes to rest is not waited for at each look for a link. */
const LOOK_TIMEOUT_MS = 3000

/** What is only known once the page is asked for, so never in a prefetch. */
const URL_DATA = new Set(['searchParams', 'params'])
/** What reads the request, which a cached function cannot. */
const REQUEST_DATA = new Set([
  ...URL_DATA,
  'cookies',
  'headers',
  'draftMode',
  'connection',
])

export function describeInstant(
  {
    from,
    link,
    changed,
    shell,
    screenshot,
    waiting,
    later = [],
    notPrefetched: urlData = [],
    blocking,
  }: Instant,
  /** The page the click goes back to, for `Instant.back`. */
  backTo?: string
): { summary: string; lines: string[] } {
  const action =
    backTo !== undefined
      ? `After a click back to ${backTo}`
      : from === null
        ? 'When the page is loaded'
        : link
          ? `After a click on ${from}`
          : `After a navigation from ${from}, which has no link to this page`
  const reason = ({ ms, on }: Waiting, subject = 'It waits') => {
    const [longest] = on
    if (!longest) return ''
    const at = ({ name, source, caller }: Waiting['on'][0]) =>
      name + (source ? ` (${source}${caller ? `, from ${caller}` : ''})` : '')
    // It takes no time, and is still why the rest cannot be prefetched.
    const inUrl = on.find(({ name }) => URL_DATA.has(name))
    return `${subject} ${formatDuration(ms)}${ms > longest.ms * 1.2 ? ', mostly' : ''} for ${at(longest)}${inUrl && inUrl !== longest ? `, after ${at(inUrl)}` : ''}.`
  }
  // A large page can have many parts that wait for the same thing, so that is
  // said once. What takes longest is first, and `--json` has all of them.
  const groups = new Map<string, Waiting[]>()
  for (const each of [...waiting].sort((x, y) => y.ms - x.ms)) {
    const [longest] = each.on
    const key = longest ? `${longest.name} ${longest.source}` : ''
    groups.set(key, [...(groups.get(key) ?? []), each])
  }
  const group = (parts: Waiting[]) => {
    const texts = parts.slice(0, LATER_PARTS).map(({ content, fallback }) => {
      const text = content ? `"${shorten(content)}"` : 'a part with no text'
      return fallback ? `${text}, in place of "${shorten(fallback)}"` : text
    })
    const rest = parts.length - texts.length
    return `Comes later: ${texts.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}. ${reason(parts[0], parts.length > 1 ? 'They wait up to' : undefined)}`.trimEnd()
  }
  const restGroups = [...groups.values()].slice(LATER_PARTS).flat().length
  const names = new Set(waiting.flatMap(({ on }) => on.map(({ name }) => name)))
  const reasons = waiting
    .flatMap((each) => reason(each, 'The page waits') || [])
    .slice(0, LATER_PARTS)
  if (blocking !== undefined) {
    return {
      summary: `${action}, nothing of the page is on screen until its data is there.`,
      lines: [
        ...reasons,
        blocking === 'opted out'
          ? 'A layout or page that is opened exports `instant = false`, so this may be intended.'
          : `Put the part that waits in <Suspense> with a fallback, or cache it if it can be reused: ${GUIDES}/instant-navigation#fixing-a-navigation-that-blocks`,
      ],
    }
  }
  if (!changed && waiting.length + later.length > 0) {
    // React keeps what a boundary shows when only its props change.
    return {
      summary: `${action}, the screen does not change until the data is there.`,
      lines: [
        ...reasons,
        'The <Suspense> boundary keeps its old content. To show that it is loading, give it a key that changes with the search params, or show the pending state with useLinkStatus.',
      ],
    }
  }
  if (waiting.length === 0 && later.length === 0) {
    return {
      summary: `${action}, the whole page is on screen at once.`,
      lines: [],
    }
  }
  const lines = shell.split('\n')
  const parts = waiting.length + (later.length > 0 ? 1 : 0)
  return {
    summary: `${action}, a part of the page is on screen at once. ${parts} ${parts === 1 ? 'part comes' : 'parts come'} later.`,
    lines: [
      from === null
        ? 'On screen first:'
        : 'On screen at once, from what the link prefetched:',
      ...(shell ? lines.slice(0, SHELL_LINES) : ['(no text)']).map(
        (line) => `| ${line}`
      ),
      ...(lines.length > SHELL_LINES
        ? [`| … ${lines.length - SHELL_LINES} more lines`]
        : []),
      `Screenshot: ${screenshot}`,
      ...[...groups.values()].slice(0, LATER_PARTS).map(group),
      ...(restGroups > 0
        ? [
            `${restGroups} more ${restGroups === 1 ? 'part comes' : 'parts come'} later. --json lists all.`,
          ]
        : []),
      ...(later.length > 0
        ? [
            `Comes later: ${later
              .slice(0, 3)
              .map((line) => `"${shorten(line)}"`)
              .join(
                ', '
              )}${later.length > 3 ? ' …' : ''}, from code that runs in the browser.`,
          ]
        : []),
      // Said only where it is known to help: a click can show what a link
      // prefetched, and what the URL decides is not part of that.
      ...(urlData.length > 0
        ? [
            `The prefetch leaves out everything that comes after \`await ${urlData.join('` or `await ')}\`, cached data too. To show more at once, await ${urlData.length > 1 ? 'them' : 'it'} only in the component that needs ${urlData.length > 1 ? 'them' : 'it'}, inside <Suspense>: ${GUIDES}/optimizing-the-static-shell#push-data-access-down`,
            `If the route uses Partial Prefetching, <Link prefetch={true}> also prefetches what is cached for its own URL: ${GUIDES}/optimizing-prefetching#resolve-url-data-at-prefetch-time`,
          ]
        : []),
      ...(from !== null && [...names].some((name) => !REQUEST_DATA.has(name))
        ? [
            `The prefetch leaves out data that is read without "use cache". If it can be reused between requests, cache it: ${GUIDES}/optimizing-the-static-shell#cache-reusable-work`,
          ]
        : []),
      `To keep this as a test, assert what is on screen inside instant() from @next/playwright: ${GUIDES}/instant-navigation#prevent-regressions-with-e2e-tests`,
    ],
  }
}

const shorten = (text: string) =>
  text.length > 40 ? `${text.slice(0, 39)}…` : text

/** Runs in the page, before its own scripts. */
function trackWaiting() {
  type Segments = [
    segment: unknown,
    slots: Record<string, Segments>,
    url?: unknown,
    refetch?: unknown,
    hints?: number,
  ]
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
    memoizedProps: any
    stateNode: any
    _debugOwner?: any
    _debugInfo?: Info[] | null
  }
  type Awaited = { name: string; start: number; end: number; stack: Frame[] }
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
  const isUrlData = (name: string) =>
    name === 'searchParams' || name === 'params'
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

  let pending: { fiber: Fiber; owner: string | null; fallback: string }[] = []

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
              owner: boundary,
              fallback,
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

  /**
   * React keeps what a component waited for on what it rendered, and drops it
   * when that is a fragment. The parent's props still have it.
   */
  function infoOf({ _debugInfo, memoizedProps }: Fiber): Set<Info> {
    const info = new Set<Info>(_debugInfo ?? [])
    const children = memoizedProps?.children
    for (const child of Array.isArray(children) ? children : [children]) {
      for (const node of [child, child?._payload?.value])
        for (const each of node?._debugInfo ?? []) info.add(each)
    }
    return info
  }

  /** `anywhere`: also what was waited for outside of a boundary. */
  function waited(anywhere: boolean) {
    const found = new Map(
      pending.map((entry) => [entry.fiber, [] as Awaited[]] as const)
    )
    // A boundary can be replaced when the response arrives. The one that takes
    // its place is of the same component.
    const boundaries: Fiber[] = []
    const collect = (fiber: Fiber | null) => {
      for (let each = fiber; each; each = each.sibling) {
        if (each.tag === SUSPENSE) boundaries.push(each)
        collect(each.child)
      }
    }
    collect(root())
    const isOf = (each: Fiber, fiber: Fiber) =>
      each === fiber || each.alternate === fiber
    const waitingFibers = pending.map(({ fiber }) => fiber)
    for (const { fiber, owner } of pending) {
      if (boundaries.some((each) => isOf(each, fiber))) continue
      const other = boundaries.find(
        (each) =>
          ownerOf(each) === owner &&
          !found.has(each) &&
          !waitingFibers.some((entry) => isOf(each, entry))
      )
      if (other) found.set(other, found.get(fiber)!)
    }
    const contents = new Map<Awaited[], string>()
    const seen = new Set<Info>()
    const visit = (fiber: Fiber | null, inside: Awaited[] | null) => {
      for (let each = fiber; each; each = each.sibling) {
        const own =
          found.get(each) ??
          (each.alternate ? found.get(each.alternate) : undefined)
        if (own && !each.memoizedState)
          contents.set(own, clean(textOf(each.child)))
        const here = own ?? inside
        for (const info of here ? infoOf(each) : []) {
          const { awaited, stack } = info
          if (seen.has(info)) continue
          seen.add(info)
          if (!awaited || /^rsc stream$/i.test(awaited.name)) continue
          here!.push({
            name: awaited.name || 'a promise',
            start: awaited.start,
            end: awaited.end,
            stack: (stack ?? awaited.stack ?? [])
              .slice(0, 5)
              .map(
                ([methodName, file, line1, column1]) =>
                  ({ methodName, file, line1, column1 }) as Frame
              ),
          })
        }
        visit(each.child, here)
      }
    }
    const outside: Awaited[] = []
    visit(root(), anywhere ? outside : null)
    const describe = (fallback: string, awaited: Awaited[]) => {
      awaited.sort((a, b) => a.start - b.start)
      const end = Math.max(...awaited.map((each) => each.end))
      const longest = new Map<string, any>()
      awaited.forEach(({ name, stack, ...each }, index) => {
        // React ends a `fetch` when the render it started in moves on, which
        // can be long before it answers. The next thing that was awaited
        // started when it had.
        const until = Math.max(each.end, awaited[index + 1]?.start ?? end)
        const ms = Math.round(until - each.start)
        // What the URL holds takes no time, and says why a prefetch has less.
        const least = isUrlData(name) ? 0 : 1
        if (ms >= (longest.get(name)?.ms ?? least))
          longest.set(name, { name, ms, stack })
      })
      const content = contents.get(awaited) ?? ''
      return {
        content: content.slice(0, 80),
        fallback: fallback.length > 40 ? `${fallback.slice(0, 39)}…` : fallback,
        same: content !== '' && content === fallback,
        ms: awaited.length > 0 ? Math.round(end - awaited[0].start) : 0,
        on: [...longest.values()]
          .sort((a, b) => b.ms - a.ms)
          .filter(({ name }, index) => index < 3 || isUrlData(name)),
      }
    }
    return [
      ...pending.map(({ fiber, fallback }) =>
        describe(fallback, found.get(fiber)!)
      ),
      ...(outside.length > 0 ? [describe('', outside)] : []),
    ]
  }

  /** Whether something without text is on screen, such as a skeleton. */
  function painted() {
    return [...document.body.querySelectorAll('*')].some((each) => {
      const { width, height } = each.getBoundingClientRect()
      if (width === 0 || height === 0) return false
      if (/^(img|svg|canvas|video|input|progress)$/i.test(each.tagName))
        return true
      const style = getComputedStyle(each)
      return (
        style.backgroundImage !== 'none' ||
        !/^(transparent|rgba\(.*, 0\))$/.test(style.backgroundColor) ||
        parseFloat(style.borderTopWidth) > 0
      )
    })
  }

  /** How many controls and links a person can use. */
  function usable() {
    return document.body.querySelectorAll(
      'a[href], :is(button, input, select, textarea):enabled'
    ).length
  }

  /** The segments on screen, as the router keeps them in the history. */
  const segments = (): Segments | undefined =>
    history.state?.__PRIVATE_NEXTJS_INTERNALS_TREE?.tree

  /** The segments at the click. A page that is loaded has none. */
  let left: Segments | undefined

  /**
   * Whether a layout or page that the navigation opens exports
   * `instant = false`. A layout that is already on screen does not count: its
   * export is about opening the layout, not about moving between its pages.
   */
  function optsOut() {
    const opens = (to: Segments, from: Segments | undefined): boolean => {
      if (!from || JSON.stringify(from[0]) !== JSON.stringify(to[0])) {
        // `PrefetchHint.SubtreeHasInstantFalse`: this segment or one below it.
        return ((to[4] ?? 0) & 0b10000000000000) !== 0
      }
      return Object.keys(to[1]).some((slot) =>
        opens(to[1][slot], from[1][slot])
      )
    }
    const now = segments()
    return now !== undefined && opens(now, left)
  }

  const linkTo = (target: string) =>
    [...document.querySelectorAll('a')].find(
      ({ href }) => href === new URL(target, location.href).href
    )
  const links = (target: string) => linkTo(target) !== undefined

  /**
   * The first pages this one links to with `<Link>`, which are safe to open: a
   * plain link can be a sign-out. One of each path.
   */
  function linked(limit: number): string[] {
    const found = new Map<string, string>()
    for (const each of document.querySelectorAll('a')) {
      const key = Object.keys(each).find((name) =>
        name.startsWith('__reactProps$')
      )
      const props = key && (each as unknown as Record<string, any>)[key]
      const { origin, pathname, href } = new URL(each.href, location.href)
      if (
        props?.onMouseEnter &&
        props.onTouchStart &&
        origin === location.origin &&
        pathname !== location.pathname &&
        !found.has(pathname)
      )
        found.set(pathname, href)
    }
    return [...found.values()].slice(0, limit)
  }

  /** Clicks a link to `target` when there is one, as it may prefetch. */
  function go(target: string) {
    left = segments()
    const link = linkTo(target)
    if (link) link.click()
    else {
      const { next } = window as unknown as {
        next: { router: { push(href: string): void } }
      }
      next.router.push(target)
    }
  }

  Object.assign(window, {
    __nextCheckInstant: {
      shell,
      waited,
      painted,
      usable,
      optsOut,
      links,
      linked,
      go,
    },
  })
}
