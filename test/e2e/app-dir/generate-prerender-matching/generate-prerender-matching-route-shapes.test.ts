import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'

type DynamicRoute = { fallback: false | null | string }

describe('parameter matching complex route shapes', () => {
  const { next, isNextStart } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'complex-routes'),
  })

  it('applies root and catch-all parameter policies in order', async () => {
    for (const pathname of [
      '/en/catch-all/known/deep',
      '/en/catch-all/novel/deep',
    ]) {
      const response = await next.fetch(pathname)
      expect(response.status).toBe(200)
      expect(await response.text()).toContain(
        `en/${pathname.split('/').slice(3).join('/')}`
      )
    }

    expect((await next.fetch('/fr/catch-all/novel/deep')).status).toBe(404)
  })

  it('closes both forms of an optional catch-all miss', async () => {
    for (const pathname of [
      '/en/optional-catch-all',
      '/en/optional-catch-all/known/deep',
    ]) {
      expect((await next.fetch(pathname)).status).toBe(200)
    }

    expect((await next.fetch('/en/optional-catch-all/novel')).status).toBe(404)
    expect((await next.fetch('/fr/optional-catch-all')).status).toBe(404)
  })

  it('merges an agreed policy for a param shared by parallel slots', async () => {
    for (const item of ['known', 'novel']) {
      const response = await next.fetch(`/en/parallel/${item}`)
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain(`children:en/${item}`)
      expect(html).toContain(`left:en/${item}`)
      expect(html).toContain(`right:en/${item}`)
    }

    expect((await next.fetch('/fr/parallel/novel')).status).toBe(404)
  })

  if (isNextStart) {
    it('does not print parameter matching diagnostics by default', () => {
      expect(next.cliOutput).not.toContain('Experimental parameter matching')
      expect(next.cliOutput).not.toContain('Emitted dynamic route patterns')
    })

    it('emits root-gated matchers for catch-all and parallel routes', async () => {
      const manifest = JSON.parse(
        await next.readFile('.next/prerender-manifest.json')
      ) as {
        dynamicRoutes: Record<string, DynamicRoute>
      }

      expect(
        manifest.dynamicRoutes['/[lang]/catch-all/[...parts]'].fallback
      ).toBe(false)
      expect(
        typeof manifest.dynamicRoutes['/en/catch-all/[...parts]'].fallback
      ).toBe('string')
      expect(manifest.dynamicRoutes['/[lang]/parallel/[item]'].fallback).toBe(
        false
      )
      expect(
        typeof manifest.dynamicRoutes['/en/parallel/[item]'].fallback
      ).toBe('string')
    })
  }
})

describe('parameter matching foreground policy', () => {
  const { next, isNextDev, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'foreground-policy'),
  })

  if (skipped || isNextDev) {
    it.skip('only runs against a production route cache', () => {})
    return
  }

  function readShellMarker(body: string): string {
    const match = body.match(/data-shell-marker="[^"]+">([^<]+)</)
    expect(match).not.toBeNull()
    return match![1]
  }

  async function render(pathname: string) {
    const response = await next.fetch(pathname)
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain(`<p id="params">${pathname.split('/').at(-1)}</p>`)
    return { body, marker: readShellMarker(body) }
  }

  it('generates a distinct shell before returning a blocking miss', async () => {
    const first = await render('/blocking/novel-a')
    const other = await render('/blocking/novel-b')

    expect(other.marker).not.toBe(first.marker)
    expect(first.body).not.toContain('<p id="shell">waiting for params</p>')
    expect(other.body).not.toContain('<p id="shell">waiting for params</p>')

    const repeat = await render('/blocking/novel-a')
    expect(repeat.marker).toBe(first.marker)
  })

  it('returns the shared build shell for a fallback miss', async () => {
    const first = await render('/fallback/novel-a')
    const other = await render('/fallback/novel-b')

    expect(other.marker).toBe(first.marker)
    expect(first.body).toContain('<p id="shell">waiting for params</p>')
    expect(other.body).toContain('<p id="shell">waiting for params</p>')
  })
})
