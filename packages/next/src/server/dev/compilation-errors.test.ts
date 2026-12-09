import {
  getRouteFromErrorFile,
  isSharedRoute,
  selectCompilationErrorsForPage,
} from './compilation-errors'

describe('selectCompilationErrorsForPage', () => {
  it('returns the errors of the requested page', () => {
    const errors = selectCompilationErrorsForPage({
      page: '/broken',
      errorsByRoute: new Map([
        ['/ok', ['ok-error']],
        ['/broken', ['broken-error']],
      ]),
      unattributedErrors: [],
    })

    expect(errors).toEqual(['broken-error'])
  })

  it('matches the entry page of an app route', () => {
    const errors = selectCompilationErrorsForPage({
      page: '/broken/page',
      errorsByRoute: new Map([
        ['/ok', ['ok-error']],
        ['/broken', ['broken-error']],
      ]),
      unattributedErrors: [],
    })

    expect(errors).toEqual(['broken-error'])
  })

  it('keeps errors of routes that every page renders', () => {
    const errors = selectCompilationErrorsForPage({
      page: '/ok',
      errorsByRoute: new Map([
        ['/_app', ['app-error']],
        ['/other', ['other-error']],
      ]),
      unattributedErrors: [],
    })

    expect(errors).toEqual(['app-error'])
  })

  it('keeps errors that could not be attributed to a route', () => {
    const errors = selectCompilationErrorsForPage({
      page: '/ok',
      errorsByRoute: new Map([['/other', ['other-error']]]),
      unattributedErrors: ['config-error'],
    })

    expect(errors).toEqual(['config-error'])
  })

  it('returns an empty list when no error concerns the page', () => {
    const errors = selectCompilationErrorsForPage({
      page: '/ok',
      errorsByRoute: new Map([['/other', ['other-error']]]),
      unattributedErrors: [],
    })

    expect(errors).toEqual([])
  })
})

describe('isSharedRoute', () => {
  it('treats the pages router and middleware entries as shared', () => {
    expect(isSharedRoute('/_app')).toBe(true)
    expect(isSharedRoute('/_document')).toBe(true)
    expect(isSharedRoute('/middleware')).toBe(true)
    expect(isSharedRoute('/ok')).toBe(false)
  })
})

describe('getRouteFromErrorFile', () => {
  it('resolves an app router page file with a location suffix', () => {
    expect(getRouteFromErrorFile('./app/ok/page.tsx:1:1')).toBe('/ok')
  })

  it('resolves a nested app router page file', () => {
    expect(getRouteFromErrorFile('./app/blog/[slug]/page.tsx:2:3')).toBe(
      '/blog/[slug]'
    )
  })

  it('ignores route groups and parallel slots', () => {
    expect(getRouteFromErrorFile('./app/(marketing)/about/page.tsx:1:1')).toBe(
      '/about'
    )
    expect(getRouteFromErrorFile('./app/@modal/(.)photo/page.tsx:1:1')).toBe(
      '/photo'
    )
  })

  it('resolves a layout of the segment it belongs to', () => {
    expect(getRouteFromErrorFile('./app/blog/layout.tsx:1:1')).toBe('/blog')
  })

  it('resolves the app root', () => {
    expect(getRouteFromErrorFile('./app/page.tsx:1:1')).toBe('/')
  })

  it('resolves a pages router file', () => {
    expect(getRouteFromErrorFile('./pages/docs/[slug].tsx:2:3')).toBe(
      '/docs/[slug]'
    )
    expect(getRouteFromErrorFile('./pages/index.tsx:1:1')).toBe('/')
  })

  it('returns null for a file that is not a page', () => {
    expect(getRouteFromErrorFile('./components/counter.tsx:1:1')).toBeNull()
  })

  it('returns null when the error has no file', () => {
    expect(getRouteFromErrorFile(undefined)).toBeNull()
  })
})
