function ignoredStaticUrl() {
  return new URL(/* turbopackIgnore: true */ './missing.txt', import.meta.url)
}

function ignoredDynamicUrl(name) {
  return new URL(/* turbopackIgnore: true */ name, import.meta.url)
}

function optionalPartiallyDynamicUrl(options = {}) {
  return new URL(/* turbopackOptional: true */ options.url, import.meta.url)
}

function partiallyDynamicUrl(options = {}) {
  // Not ignored, so the `undefined` alternative fails to resolve and is
  // reported with a hint suggesting `turbopackIgnore`.
  return new URL(options.url, import.meta.url)
}

// Never called: these only check that the hint names the matching magic comment.
export function partiallyDynamicImport(options = {}) {
  return import(options.path)
}

export function partiallyDynamicRequire(options = {}) {
  return require(options.path)
}

function expectUnbundledUrl(url, name) {
  expect(url).toBeInstanceOf(URL)
  expect(url.protocol).toBe('file:')
  expect(url.pathname).toMatch(new RegExp(`/new-url-ignore/input/${name}$`))
}

it('leaves an ignored static new URL() to runtime', () => {
  expectUnbundledUrl(ignoredStaticUrl(), 'missing.txt')
})

it('leaves an ignored dynamic new URL() to runtime', () => {
  expectUnbundledUrl(ignoredDynamicUrl('./runtime.txt'), 'runtime.txt')
})

it('supports turbopackOptional on new URL()', () => {
  expectUnbundledUrl(
    optionalPartiallyDynamicUrl({ url: './runtime.txt' }),
    'runtime.txt'
  )
})

it('keeps a partially dynamic new URL() working at runtime', () => {
  expectUnbundledUrl(
    partiallyDynamicUrl({ url: './runtime.txt' }),
    'runtime.txt'
  )
})

function ignoredGlobalThisUrl() {
  return new globalThis.URL(
    /* turbopackIgnore: true */ './missing-global-this.txt',
    import.meta.url
  )
}

it('leaves an ignored new globalThis.URL() to runtime', () => {
  expectUnbundledUrl(ignoredGlobalThisUrl(), 'missing-global-this.txt')
})

function ignoredAliasedUrl() {
  const URL = globalThis.URL
  return new URL(
    /* turbopackIgnore: true */ './missing-aliased.txt',
    import.meta.url
  )
}

it('leaves an ignored new URL() of an aliased constructor to runtime', () => {
  expectUnbundledUrl(ignoredAliasedUrl(), 'missing-aliased.txt')
})

function ignoredShadowedGlobalThisUrl() {
  const globalThis = { URL: global.URL }
  return new globalThis.URL(
    /* turbopackIgnore: true */ './missing-shadowed.txt',
    import.meta.url
  )
}

it('leaves an ignored new URL() through a shadowed globalThis to runtime', () => {
  expectUnbundledUrl(ignoredShadowedGlobalThisUrl(), 'missing-shadowed.txt')
})

function ignoredComputedGlobalThisUrl() {
  return new globalThis['URL'](
    /* turbopackIgnore: true */ './missing-computed.txt',
    import.meta.url
  )
}

it('leaves an ignored new globalThis["URL"]() to runtime', () => {
  expectUnbundledUrl(ignoredComputedGlobalThisUrl(), 'missing-computed.txt')
})
