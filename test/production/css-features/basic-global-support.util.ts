import type { NextInstance } from 'e2e-utils'

export async function getStylesheetContents(
  next: NextInstance,
  items: {
    length: number
    eq: (i: number) => { attr: (name: string) => string | undefined }
  }
): Promise<string[]> {
  const results: string[] = []
  for (let i = 0; i < items.length; i++) {
    const item = items.eq(i)
    const href = (item.attr('href') ?? '').replace(/^\/foo\//, '/')
    const res = await next.fetch(href)
    if (res.status !== 200)
      throw new Error(`Failed to load stylesheet: ${href}`)
    const pathname = new URL(href, next.url).pathname
    const text = await res.text()
    results.push(
      `${pathname.replace(/\/([0-9a-z_-]{7,})\.(css|js)\b/g, '/HASH.$2')}:\n${text
        .replace(/\/\*.*?\*\/\n?/g, '')
        .replace(/(\?dpl=[^)"']+)/g, '')
        .trim()}`
    )
  }
  return results
}

export async function assertSingleGlobalCss(
  next: NextInstance,
  useLightningcss: boolean,
  isTurbopack: boolean
) {
  const $ = await next.render$('/')

  const cssSheet = $('link[rel="stylesheet"]')
  const cssContent = await getStylesheetContents(next, cssSheet)

  if (isTurbopack && useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/immutable/chunks/HASH.css:
     .red-text{color:red}",
     ]
    `)
  } else if (isTurbopack && !useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/immutable/chunks/HASH.css:
     .red-text{color:red}",
     ]
    `)
  } else if (useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/css/HASH.css:
     .red-text{color:red}",
     ]
    `)
  } else {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/css/HASH.css:
     .red-text{color:red}",
     ]
    `)
  }
}
