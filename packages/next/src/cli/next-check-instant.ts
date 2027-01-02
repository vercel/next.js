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
  /**
   * A picture of the shell, relative to the working directory. Absent when
   * there is no shell to take one of.
   */
  screenshot?: string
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
   * Where the browser was in the end, when that is not this page: a click that
   * was prevented, or a page that sends its visitor on. The rest is then not
   * about this page.
   */
  ended?: string
  /** Set when the page showed an error instead of its content. */
  failed?: true
  /** `false` when the page never stopped changing: more can come later. */
  settled?: false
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
  screenshotDir: string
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
    let failed = await page.failed()
    // A document with nothing prerendered cannot be held: the dev server
    // answers with an error. What a visitor gets is what loads without the hold,
    // and none of it is there at first.
    const unheld = failed === 'answered'
    if (unheld) {
      navigates = false
      before = undefined
      await page.release()
      await page.navigate(url)
      await page.settled()
      failed = await page.failed()
    }
    const failure = (): Instant => ({
      from: navigates && from ? from.pathname + from.search : null,
      link: navigates && link,
      changed: false,
      shell: '',
      waiting: [],
      failed: true,
    })
    if (failed) return failure()
    const text = unheld ? '' : await shell()
    if (text === null) return undefined
    const changed = text !== before
    const blank =
      unheld ||
      (text === '' &&
        !(await page.evaluate<boolean>('window.__nextCheckInstant.painted()')))
    const usable = () =>
      page.evaluate<number>('window.__nextCheckInstant.usable()')
    const usableAtOnce = await usable()
    const file = path.join(
      screenshotDir,
      `${(url.pathname + url.search).replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '') || 'index'}.png`
    )
    if (!unheld) {
      await mkdir(screenshotDir, { recursive: true })
      await writeFile(file, await page.screenshot())
    }
    const screenshot = !unheld && {
      screenshot: path.relative(process.cwd(), file),
    }
    await page.release()
    const settled = await page.settled()
    if (await page.failed()) return failure()
    const at = new URL(await page.evaluate<string>('location.href'))
    // A page can add to its own search params. When only those were to change,
    // it has to have left the ones it came from.
    const reached =
      at.origin === url.origin &&
      placeOf({ pathname: at.pathname, search: '' }) ===
        placeOf({ pathname: url.pathname, search: '' }) &&
      (from?.pathname !== url.pathname ||
        !navigates ||
        placeOf(at) !== placeOf(from))
    if (!reached) {
      return {
        from: navigates && from ? from.pathname + from.search : null,
        link: navigates && link,
        changed,
        shell: text,
        ...screenshot,
        waiting: [],
        ended: at.origin === url.origin ? at.pathname + at.search : at.origin,
      }
    }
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
    let later: string[] = []
    if (end !== null && (recorded.length === 0 || unnamed)) {
      const { added, counted } = cameLater(text, end)
      later = added
      // Another number is new content, such as a price, unless it goes on
      // changing by itself, as a clock does.
      if (counted.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, CLOCK_MS))
        const still = new Set((await shell())?.split('\n'))
        const steady = new Set(counted.filter((line) => still.has(line)))
        later = end
          .split('\n')
          .filter((line) => added.includes(line) || steady.has(line))
      }
    }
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
      ...screenshot,
      ...(blocks && {
        blocking: optedOut ? ('opted out' as const) : ('blocks' as const),
      }),
      ...(later.length > 0 && { later }),
      ...(!settled && { settled }),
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
    await page.dispose().catch(() => {})
  }
}

/** A page without what a redirect may add or drop: the final slash. */
const placeOf = ({ pathname, search }: Pick<URL, 'pathname' | 'search'>) =>
  pathname.replace(/(.)\/$/, '$1') + search

/** Longer than a clock that shows seconds takes to change. */
const CLOCK_MS = 1100

/** The lines of `end` that `shell` has not, and those with another number. */
function cameLater(shell: string, end: string) {
  const withoutNumbers = (line: string) => line.replace(/\d+/g, '0')
  const lines = shell.split('\n')
  const there = new Set(lines)
  const similar = new Set(lines.map(withoutNumbers))
  const came = end.split('\n').filter((line) => !there.has(line))
  return {
    added: came.filter((line) => !similar.has(withoutNumbers(line))),
    counted: came.filter((line) => similar.has(withoutNumbers(line))),
  }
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

/** A navigation, what of the page it shows at the click, and what comes later. */
export function describeInstant(
  {
    from,
    link,
    changed,
    shell,
    waiting,
    later = [],
    notPrefetched: urlData = [],
    blocking,
    ended,
    failed,
    settled,
  }: Instant,
  to: string
): { summary: string; lines: string[] } {
  const navigation =
    from === null
      ? `${to}, loaded directly`
      : `${from} → ${to}${link ? '' : ' (no link found)'}`
  const moment = from === null ? 'at first' : 'at the click'
  if (ended !== undefined) {
    return {
      summary: `${navigation}: not checked, the browser ended on ${ended}.`,
      lines: [],
    }
  }
  if (failed) {
    return {
      summary: `${navigation}: not checked, the page shows an error instead of its content.`,
      lines: [],
    }
  }
  const reason = ({ ms, on }: Waiting) => {
    const [longest] = on
    if (!longest) return ''
    const at = ({ name, source, caller }: Waiting['on'][0]) =>
      name + (source ? ` (${source}${caller ? `, from ${caller}` : ''})` : '')
    // It takes no time, and is still why the rest cannot be prefetched.
    const inUrl = on.find(({ name }) => URL_DATA.has(name))
    return `Waits ${formatDuration(ms)}${ms > longest.ms * 1.2 ? ', mostly' : ''} for ${at(longest)}${inUrl && inUrl !== longest ? `, after ${at(inUrl)}` : ''}.`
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
      return fallback ? `${text} replaces "${shorten(fallback)}"` : text
    })
    const rest = parts.length - texts.length
    return `Later: ${texts.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}. ${reason(parts[0])}`.trimEnd()
  }
  const restGroups = [...groups.values()].slice(LATER_PARTS).flat().length
  const reasons = waiting
    .flatMap((each) => reason(each) || [])
    .slice(0, LATER_PARTS)
  if (blocking !== undefined) {
    return {
      summary: `${navigation}: nothing of the page is on screen until its data is there.`,
      lines: [
        ...reasons,
        blocking === 'opted out'
          ? 'A layout or page that is opened exports `instant = false`, so this may be intended.'
          : `Put what waits in <Suspense>, or cache it if it can be reused: ${GUIDES}/instant-navigation`,
      ],
    }
  }
  if (!changed && waiting.length + later.length > 0) {
    // React keeps what a boundary shows when only its props change.
    return {
      summary: `${navigation}: the screen does not change until the data is there.`,
      lines: [
        ...reasons,
        'To show that it is loading, give the <Suspense> boundary a key that changes with the search params, or use useLinkStatus.',
      ],
    }
  }
  const unsettled =
    settled === false
      ? ['The page never stopped changing, so more can come later.']
      : []
  if (waiting.length === 0 && later.length === 0) {
    return {
      summary: `${navigation}: the whole page is on screen ${moment}.`,
      lines: unsettled,
    }
  }
  const lines = shell.split('\n')
  const parts = waiting.length + (later.length > 0 ? 1 : 0)
  // What the URL decides is left out of a prefetch, cached or not, unless the
  // link asks for it.
  const kinds = waiting.map(({ on }) => ({
    url: on.some(({ name }) => urlData.includes(name)),
    data: on.some(({ name }) => !REQUEST_DATA.has(name)),
  }))
  return {
    summary: `${navigation}: part of the page is on screen ${moment}, ${parts} ${parts === 1 ? 'part' : 'parts'} later.`,
    lines: [
      ...(shell ? lines.slice(0, SHELL_LINES) : ['(no text)']).map(
        (line) => `| ${line}`
      ),
      ...(lines.length > SHELL_LINES
        ? [`| … ${lines.length - SHELL_LINES} more lines`]
        : []),
      ...[...groups.values()].slice(0, LATER_PARTS).map(group),
      ...(restGroups > 0 ? [`Later: ${restGroups} more, in --json.`] : []),
      ...(later.length > 0
        ? [
            `Later: ${later
              .slice(0, 3)
              .map((line) => `"${shorten(line)}"`)
              .join(
                ', '
              )}${later.length > 3 ? ' …' : ''}, from code that runs in the browser.`,
          ]
        : []),
      ...unsettled,
      ...(from !== null && kinds.some(({ url, data }) => data && !url)
        ? [
            'To show data at the click, cache it with "use cache" if it can be reused.',
          ]
        : []),
      ...(urlData.length > 0
        ? [
            `To show what depends on ${urlData.join(' or ')} at the click, ${kinds.some(({ url, data }) => url && data) ? 'cache it if it can be reused and ' : ''}set prefetch={true} on the link: ${GUIDES}/optimizing-prefetching`,
          ]
        : []),
      `Guide, with how to test this using instant(): ${GUIDES}/instant-navigation`,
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
  const OFFSCREEN = 22
  const ACTIVITY = 31
  // The previous page stays in the tree, hidden.
  const hidden = (fiber: Fiber) =>
    (fiber.tag === ACTIVITY && fiber.memoizedProps?.mode === 'hidden') ||
    (fiber.tag === OFFSCREEN && fiber.memoizedState != null)
  /** When the click was made. React's times share this clock. */
  let clicked = -Infinity
  // Server times are mapped onto the browser's clock with some slack.
  const SLACK_MS = 50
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
      if (hidden(each)) continue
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
        if (hidden(each)) continue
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
        if (hidden(each)) continue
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
        if (hidden(each)) continue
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
          // What the page before, or a layout that stays, waited for.
          if (awaited.start < clicked - SLACK_MS) continue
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
    clicked = performance.now()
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
