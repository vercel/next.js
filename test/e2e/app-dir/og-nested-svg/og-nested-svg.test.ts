import { nextTestSetup } from 'e2e-utils'

function svgDataUri(svg: string) {
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64')
}

const smallSvg = svgDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#00ff00"/></svg>'
)

const tinySvg = svgDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#0000ff"/></svg>'
)

const nestedHugeSvg = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64"><image x="0" y="0" width="32704" height="32767" xlink:href="${tinySvg}"/></svg>`
)

describe('og-nested-svg', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('renders an SVG passed as an ImageResponse img source', async () => {
    const res = await next.fetch(
      `/api/og-img?img=${encodeURIComponent(smallSvg)}`
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('image/png')
  })

  it('accepts a nested SVG image larger than the ImageResponse output', async () => {
    const res = await next.fetch(
      `/api/og-img?img=${encodeURIComponent(nestedHugeSvg)}`
    )
    // Every renderer returns 200 here, so these assertions cannot tell
    // resvg (the default) and sharp apart. The difference is in how the
    // nested image is rasterized: resvg draws it into the 64x64 output
    // directly, while sharp first rasterizes the declared 32704x32767 size
    // through librsvg/Cairo, allocating a ~4.3 GB intermediate surface
    // before downscaling. That gap only shows up in local timing and memory
    // measurements (captured in the PR description), which are too
    // environment-dependent to assert in CI.
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('image/png')
  })
})
