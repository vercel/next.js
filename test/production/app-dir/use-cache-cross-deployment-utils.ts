import { type NextInstance, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

export async function execute(
  next: NextInstance,
  envKey: string,
  id: string,
  includeRuntimeEntrypoints = false
) {
  await next.stop()
  if (envKey !== 'default') {
    next.env[envKey] = id
  }
  try {
    await next.start()

    let keyRoot: string,
      keyNested: string,
      keyArgumentUseCache: string,
      keyArgumentUseClient: string,
      keyArgumentUseServer: string,
      keyPrerender: string,
      keyImportUseClient: string,
      keyImportUseClientImage: string,
      keyImportUseClientNested: string,
      keyRoute: string,
      dataRoot: string,
      dataNested: string,
      dataArgumentUseCache: string,
      dataArgumentUseClient: string,
      dataArgumentUseServer: string,
      dataPrerender: string,
      dataImportUseClient: string,
      dataImportUseClientImage: string,
      dataImportUseClientNested: string,
      dataRoute: string,
      imageSrc: string
    {
      const match = next.cliOutput.match(
        /^CustomCacheHandler::get .* \[\["_N_T_\/layout","_N_T_\/\(site\)\/layout","_N_T_\/\(site\)\/prerender\/layout","_N_T_\/\(site\)\/prerender\/page","_N_T_\/prerender"\]\]$/m
      )
      expect(match).toBeArray()
      keyPrerender = match[0]
      const browser = await next.browser(`/prerender`)
      dataPrerender = await browser.elementById('data').text()
    }

    {
      const logs = next.getCliOutputFromHere()
      const browser = await next.browser(`/import-use-client`)
      dataImportUseClient = await browser.elementById('data').text()
      // Client references are only known during serialization, so they aren't part of the coarse
      // cache key; instead the coarse key holds a redirect entry and the real entry lives at a
      // "specific" key = coarse key + a hash suffix derived from the accessed client references'
      // resolved manifest values.
      const matches = [
        ...logs().matchAll(
          /^CustomCacheHandler::get .* \[\["_N_T_\/layout","_N_T_\/import-use-client\/layout","_N_T_\/import-use-client\/page","_N_T_\/import-use-client"\]\]$/gm
        ),
      ]
      expect(matches).not.toBeEmpty()
      keyImportUseClient = matches.map((m) => m[0]).join('\n')
    }

    {
      const logs = next.getCliOutputFromHere()
      const browser = await next.browser(`/import-use-client-image`)
      dataImportUseClientImage = await browser.elementById('data').text()
      imageSrc = await browser.elementById('cached-image').getAttribute('src')
      const matches = [
        ...logs().matchAll(
          /^CustomCacheHandler::get .* \[\["_N_T_\/layout","_N_T_\/import-use-client-image\/layout","_N_T_\/import-use-client-image\/page","_N_T_\/import-use-client-image"\]\]$/gm
        ),
      ]
      expect(matches).not.toBeEmpty()
      keyImportUseClientImage = matches.map((m) => m[0]).join('\n')
    }

    {
      const logs = next.getCliOutputFromHere()
      const browser = await next.browser(`/import-use-client-nested`)
      dataImportUseClientNested = await browser.elementById('data').text()
      const matches = [
        ...logs().matchAll(
          /^CustomCacheHandler::get .* \[\["_N_T_\/layout","_N_T_\/import-use-client-nested\/layout","_N_T_\/import-use-client-nested\/page","_N_T_\/import-use-client-nested"\]\]$/gm
        ),
      ]
      expect(matches).not.toBeEmpty()
      // The inner cache isn't read when the outer cache entry is reused.
      keyImportUseClientNested = matches[0][0]
    }

    {
      const logs = next.getCliOutputFromHere()
      const response = await next.fetch(`/route`)
      dataRoute = await response.text()
      const match = logs().match(
        /^CustomCacheHandler::get .* \[\["_N_T_\/layout","_N_T_\/\(site\)\/layout","_N_T_\/\(site\)\/route","_N_T_\/\(site\)\/route\/route","_N_T_\/route"\]\]$/m
      )
      expect(match).toBeArray()
      keyRoute = match[0]
    }

    {
      const logs = next.getCliOutputFromHere()
      const browser = await next.browser(`/nested`)
      dataNested = await browser.elementById('data').text()
      expect(dataNested).not.toBeEmpty()
      const match = logs().match(
        /^CustomCacheHandler::get .* \[\["_N_T_\/layout","_N_T_\/nested\/layout","_N_T_\/nested\/page","_N_T_\/nested"\]\]$/m
      )
      expect(match).toBeArray()
      keyNested = match[0]
    }

    {
      const logs = next.getCliOutputFromHere()
      const browser = await next.browser(`/argument-use-cache`)
      dataArgumentUseCache = await browser.elementById('data').text()
      expect(dataArgumentUseCache).not.toBeEmpty()
      const match = logs().match(
        /^CustomCacheHandler::get .* \[\["_N_T_\/layout","_N_T_\/argument-use-cache\/layout","_N_T_\/argument-use-cache\/page","_N_T_\/argument-use-cache"\]\]$/m
      )
      expect(match).toBeArray()
      keyArgumentUseCache = match[0]
    }

    {
      const logs = next.getCliOutputFromHere()
      const browser = await next.browser(`/argument-use-client`)
      dataArgumentUseClient = await browser.elementById('data').text()
      expect(dataArgumentUseClient).not.toBeEmpty()
      const match = logs().match(
        /^CustomCacheHandler::get .* \[\["_N_T_\/layout","_N_T_\/argument-use-client\/layout","_N_T_\/argument-use-client\/page","_N_T_\/argument-use-client"\]\]$/m
      )
      expect(match).toBeArray()
      keyArgumentUseClient = match[0]
    }

    {
      const logs = next.getCliOutputFromHere()
      const browser = await next.browser(`/argument-use-server`)
      dataArgumentUseServer = await browser.elementById('data').text()
      expect(dataArgumentUseServer).not.toBeEmpty()
      const match = logs().match(
        /^CustomCacheHandler::get .* \[\["_N_T_\/layout","_N_T_\/argument-use-server\/layout","_N_T_\/argument-use-server\/page","_N_T_\/argument-use-server"\]\]$/m
      )
      expect(match).toBeArray()
      keyArgumentUseServer = match[0]
    }

    {
      const logs = next.getCliOutputFromHere()
      const browser = await next.browser(`/`)
      dataRoot = await browser.elementById('data').text()
      expect(dataRoot).not.toBeEmpty()
      const match = logs().match(
        /^CustomCacheHandler::get .* \[\["_N_T_\/layout","_N_T_\/\(site\)\/layout","_N_T_\/\(site\)\/page","_N_T_\/","_N_T_\/index"\]\]$/m
      )
      expect(match).toBeArray()
      keyRoot = match[0]
    }
    const runtimeValues: Record<string, string> = {}
    if (includeRuntimeEntrypoints) {
      const metadata = await next.render$('/metadata')
      runtimeValues.metadata = metadata('title').text()
      runtimeValues.viewport =
        metadata('meta[name="theme-color"]').attr('content') ?? ''
      runtimeValues.route = dataRoute

      const parallel = await next.render$('/parallel')
      runtimeValues.parallel = parallel('#parallel-data').text()

      // Interception requires a client-side navigation, not a document fetch.
      const interceptBrowser = await next.browser('/intercept')
      try {
        await interceptBrowser.elementById('open-modal').click()
        runtimeValues.intercept = await interceptBrowser
          .elementById('intercept-data')
          .text()
      } finally {
        await interceptBrowser.close()
      }

      const actionBrowser = await next.browser('/cached-action')
      try {
        await actionBrowser.elementById('run-action').click()
        await retry(async () => {
          runtimeValues.action = await actionBrowser
            .elementById('action-data')
            .text()
          expect(runtimeValues.action).not.toBeEmpty()
        })
      } finally {
        await actionBrowser.close()
      }
    }

    const prerenderedRoutes: Record<
      string,
      { pathname: string; value: string }
    > = {}
    // Use the manifest only to discover concrete prerendered URLs; check
    // cache reuse through their observable HTTP responses below.
    const manifest = await next.readJSON('.next/prerender-manifest.json')
    for (const route of [
      'generator-layout',
      'generator-route',
      'generator-sitemap',
      'generator-image',
      'static-params',
    ]) {
      const routes = Object.keys(manifest.routes).filter(
        (pathname) =>
          pathname.startsWith(`/${route}/`) && !pathname.includes('[')
      )
      expect(routes).toHaveLength(1)
      const pathname = routes[0]
      const response = await next.fetch(pathname)
      expect({ pathname, status: response.status }).toEqual({
        pathname,
        status: 200,
      })
      const value =
        pathname.includes('generator-layout') ||
        pathname.includes('static-params')
          ? (await next.render$(pathname))('p').text()
          : await response.text()
      prerenderedRoutes[route] = { pathname, value }
    }

    return {
      prerenderedRoutes,
      runtimeValues,
      keyRoot,
      keyNested,
      keyArgumentUseCache,
      keyArgumentUseClient,
      keyArgumentUseServer,
      keyPrerender,
      keyImportUseClient,
      keyImportUseClientImage,
      keyImportUseClientNested,
      keyRoute,
      dataRoot,
      dataNested,
      dataArgumentUseCache,
      dataArgumentUseClient,
      dataArgumentUseServer,
      dataPrerender,
      dataImportUseClient,
      dataImportUseClientImage,
      dataImportUseClientNested,
      dataRoute,
      imageSrc,
    }
  } finally {
    if (envKey !== 'default') {
      delete next.env[envKey]
    }
  }
}

export function setupDurableCacheFixture(files: string) {
  return nextTestSetup({
    files,
    disableAutoSkewProtection: true,
    skipStart: true,
    env: { DURABLE_USE_CACHE_ENTRIES: '1' },
  })
}

export async function seedDurableCache(next: NextInstance) {
  await next.stop()
  await next.deleteFile('handler-remote-data.json')
  return execute(next, 'NEXT_DEPLOYMENT_ID', 'dpl-id-1', true)
}
