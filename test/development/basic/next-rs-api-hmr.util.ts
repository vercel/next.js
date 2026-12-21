import type {
  Project,
  RawEntrypoints,
  TurbopackResult,
  UpdateInfo,
} from 'next/dist/build/swc/types'
import {
  appPageCode,
  createNextRsApiProject,
  normalizeIssues,
  pagesIndexCode,
  setupNextRsApiTest,
} from './next-rs-api.util'

function raceIterators<T>(iterators: AsyncIterableIterator<T>[]) {
  const nexts = iterators.map((iterator, i) =>
    iterator.next().then((next) => ({ next, i }))
  )
  return (async function* () {
    while (true) {
      const remaining = nexts.filter((x) => x)
      if (remaining.length === 0) return
      const { next, i } = await Promise.race(remaining)
      if (!next.done) {
        yield next.value
        nexts[i] = iterators[i].next().then((next) => ({ next, i }))
      } else {
        nexts[i] = undefined
      }
    }
  })()
}

async function* filterMapAsyncIterator<T, U>(
  iterator: AsyncIterableIterator<T>,
  transform: (t: T) => U | undefined
): AsyncGenerator<Awaited<U>> {
  for await (const val of iterator) {
    const mapped = transform(val)
    if (mapped !== undefined) {
      yield mapped
    }
  }
}

/**
 * Drains the stream until no value is available for 100ms, then returns the next value.
 */
async function drainAndGetNext<T>(stream: AsyncIterableIterator<T>) {
  while (true) {
    const next = stream.next()
    const result = await Promise.race([
      new Promise((r) => setTimeout(() => r({ next }), 100)),
      next.then(() => undefined),
    ])

    if (result) return result
  }
}

type HmrCase = {
  name: string
  path: string
  type: string
  file: string
  content: string
  expectedUpdate: string | false
  expectedServerSideChange: boolean
}

const hmrCases = {
  pagesClient: {
    name: 'client-side change on a page',
    path: '/',
    type: 'page',
    file: 'pages/index.js',
    content: pagesIndexCode('hello world2'),
    expectedUpdate: '/pages/index.js',
    expectedServerSideChange: false,
  },
  pagesServer: {
    name: 'server-side change on a page',
    path: '/',
    type: 'page',
    file: 'lib/props.js',
    content: 'export default { some: "prop" }',
    expectedUpdate: false,
    expectedServerSideChange: true,
  },
  pagesClientAndServer: {
    name: 'client and server-side change on a page',
    path: '/',
    type: 'page',
    file: 'pages/index.js',
    content: pagesIndexCode('hello world2', { another: 'prop' }),
    expectedUpdate: '/pages/index.js',
    expectedServerSideChange: true,
  },
  appClient: {
    name: 'client-side change on a app page',
    path: '/app',
    type: 'app-page',
    file: 'app/app/client.tsx',
    content: '"use client";\nexport default () => <div>hello world2</div>',
    expectedUpdate: '/app/app/client.tsx',
    expectedServerSideChange: false,
  },
  appServer: {
    name: 'server-side change on a app page',
    path: '/app',
    type: 'app-page',
    file: 'app/app/page.tsx',
    content: appPageCode('hello world2'),
    expectedUpdate: false,
    expectedServerSideChange: true,
  },
} satisfies Record<string, HmrCase>

export function registerNextRsApiHmrTests(scenario: keyof typeof hmrCases) {
  describe('next.rs api', () => {
    const next = setupNextRsApiTest()
    let project: Project
    let projectUpdateSubscription: AsyncIterableIterator<UpdateInfo>

    beforeAll(async () => {
      project = await createNextRsApiProject(next.testDir)
      projectUpdateSubscription = filterMapAsyncIterator(
        project.updateInfoSubscribe(1000),
        (update) => (update.updateType === 'end' ? update.value : undefined)
      )
    })

    const {
      name,
      path,
      type,
      file,
      content,
      expectedUpdate,
      expectedServerSideChange,
    } = hmrCases[scenario]

    for (let i = 0; i < 3; i++)
      // eslint-disable-next-line no-loop-func
      it(`should have working HMR on ${name} ${i}`, async () => {
        console.log('start')
        await new Promise((r) => setTimeout(r, 1000))
        const entrypointsSubscribtion = project.entrypointsSubscribe()
        const entrypoints: TurbopackResult<RawEntrypoints | {}> = (
          await entrypointsSubscribtion.next()
        ).value
        if (!('routes' in entrypoints.value)) {
          throw new Error('Entrypoints not available due to compilation errors')
        }

        const route = entrypoints.value.routes.get(path)
        entrypointsSubscribtion.return()

        expect(route.type).toBe(type)

        let serverSideSubscription:
          | AsyncIterableIterator<TurbopackResult<void>>
          | undefined
        switch (route.type) {
          case 'page': {
            await route.htmlEndpoint.writeToDisk()
            serverSideSubscription =
              await route.dataEndpoint.serverChanged(false)
            break
          }
          case 'app-page': {
            await route.pages[0].htmlEndpoint.writeToDisk()
            serverSideSubscription =
              await route.pages[0].rscHmrEndpoint.serverChanged(false)
            break
          }
          default: {
            throw new Error('unknown route type')
          }
        }

        const result = await project.clientHmrChunkNamesSubscribe().next()
        expect(result.done).toBe(false)
        const chunkNames = result.value.value.chunkNames
        expect(chunkNames).toHaveProperty('length', expect.toBePositive())

        const subscriptions = chunkNames.map((chunkName) =>
          project.clientHmrEvents(chunkName)
        )
        await Promise.all(
          subscriptions.map(async (subscription) => {
            const result = await subscription.next()
            expect(result.done).toBe(false)
            expect(result.value.value).toHaveProperty(
              'resource',
              expect.toBeObject()
            )
            expect(result.value.value).toHaveProperty('type', 'issues')
            expect(normalizeIssues(result.value.issues)).toEqual([])
          })
        )
        console.log('waiting for events')
        const { next: updateComplete } = await drainAndGetNext(
          projectUpdateSubscription
        )
        const oldContent = await next.readFile(file)
        let ok = false
        try {
          await next.patchFile(file, content)
          let foundUpdates: string[] | false = false
          let foundServerSideChange = false
          let done = false
          const result2 = await Promise.race(
            [
              (async () => {
                const merged = raceIterators(subscriptions)
                for await (const item of merged) {
                  if (done) return
                  if (item.value.type === 'partial') {
                    expect(item.value.instruction).toEqual({
                      type: 'ChunkListUpdate',
                      merged: [
                        expect.objectContaining({
                          chunks: expect.toBeObject(),
                          entries: expect.toBeObject(),
                        }),
                      ],
                    })
                    const updates = Object.keys(
                      item.value.instruction.merged[0].entries
                    )
                    expect(updates).not.toBeEmpty()

                    foundUpdates = foundUpdates || []
                    foundUpdates.push(
                      ...Object.keys(item.value.instruction.merged[0].entries)
                    )
                  }
                }
              })(),
              serverSideSubscription &&
                (async () => {
                  for await (const { issues } of serverSideSubscription) {
                    if (done) return
                    expect(issues).toBeArray()
                    foundServerSideChange = true
                  }
                })(),
              updateComplete.then(
                (u) => new Promise((r) => setTimeout(() => r(u), 1000))
              ),
              new Promise((r) => setTimeout(() => r('timeout'), 30000)),
            ].filter((x) => x)
          )
          done = true
          expect(result2).toMatchObject({
            done: false,
            value: {
              duration: expect.toBePositive(),
              tasks: expect.toBePositive(),
            },
          })
          if (typeof expectedUpdate === 'boolean') {
            expect(foundUpdates).toBe(false)
          } else {
            expect(
              typeof foundUpdates === 'boolean'
                ? foundUpdates
                : Array.from(new Set(foundUpdates))
            ).toEqual([expect.stringContaining(expectedUpdate)])
          }
          expect(foundServerSideChange).toBe(expectedServerSideChange)
          ok = true
        } finally {
          try {
            const { next: updateComplete2 } = await drainAndGetNext(
              projectUpdateSubscription
            )
            await next.patchFile(file, oldContent)
            await updateComplete2
          } catch (e) {
            if (ok) throw e
          }
        }
      })

    if (scenario === 'pagesClient') {
      it.skip('should allow to make many HMR updates', async () => {
        console.log('start')
        await new Promise((r) => setTimeout(r, 1000))
        const entrypointsSubscribtion = project.entrypointsSubscribe()
        const entrypoints: TurbopackResult<RawEntrypoints | {}> = (
          await entrypointsSubscribtion.next()
        ).value
        if (!('routes' in entrypoints.value)) {
          throw new Error('Entrypoints not available due to compilation errors')
        }

        const route = entrypoints.value.routes.get('/')
        entrypointsSubscribtion.return()

        if (route.type !== 'page') throw new Error('unknown route type')
        await route.htmlEndpoint.writeToDisk()

        const result = await project.clientHmrChunkNamesSubscribe().next()
        expect(result.done).toBe(false)
        const chunkNames = result.value.value.chunkNames

        const subscriptions = chunkNames.map((chunkName) =>
          project.clientHmrEvents(chunkName)
        )
        await Promise.all(
          subscriptions.map(async (subscription) => {
            const result = await subscription.next()
            expect(result.done).toBe(false)
            expect(result.value.value).toHaveProperty(
              'resource',
              expect.toBeObject()
            )
            expect(result.value.value).toHaveProperty('type', 'issues')
          })
        )
        const merged = raceIterators(subscriptions)

        const file = 'pages/index.js'
        let currentContent = await next.readFile(file)
        let nextContent = pagesIndexCode('hello world2')

        const count = process.env.NEXT_TEST_CI ? 300 : 1000
        for (let i = 0; i < count; i++) {
          await next.patchFile(file, nextContent)
          const content = currentContent
          currentContent = nextContent
          nextContent = content

          while (true) {
            const { value, done } = await merged.next()
            expect(done).toBe(false)
            if (value.value.type === 'partial') {
              break
            }
          }
        }
      }, 300000)
    }
  })
}
