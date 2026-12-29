import { nextTestSetup } from 'e2e-utils'

describe('app-non-latin-static-segment', () => {
  const { next, isNextStart } = nextTestSetup({
    files: __dirname,
  })

  it('builds and serves an App Router app containing non-Latin-1 static and route-group segments', async () => {
    const homeRes = await next.fetch('/')
    expect(homeRes.status).toBe(200)
    expect(await homeRes.text()).toContain('hello world')

    const groupedRes = await next.fetch('/grouped')
    expect(groupedRes.status).toBe(200)
    expect(await groupedRes.text()).toContain('グループ')

    if (isNextStart) {
      const html = await next.readFile('.next/server/app/日本語.html')
      expect(html).toContain('こんにちは')
    }
  })
})
