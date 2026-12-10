import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { retry } from 'next-test-utils'

function makeIndexPage(runtime: string) {
  return `import ReactDOM from 'react-dom'
import Image from 'next/image'

export default function Index() {
  if (typeof window !== 'undefined') {
    window.didHydrate = true
  }
  console.log('__render__')
  return (
    <div>
      <p id="react-dom-version">{ReactDOM.version}</p>
      <Image
        id="priority-image"
        priority
        src="/noop.png"
        width={300}
        height={400}
      />
    </div>
  )
}

export const config = {
  runtime: ${JSON.stringify(runtime)}
}
`
}

export function describeConcurrentMode(
  runtime: 'experimental-edge' | 'nodejs'
) {
  describe(`Concurrent mode in the ${runtime} runtime`, () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'app'),
      overrideFiles: {
        'pages/index.js': makeIndexPage(runtime),
      },
    })

    it('flushes styled-jsx styles as the page renders', async () => {
      const html = await next.render('/use-flush-effect/styled-jsx')
      const stylesOccurrence = html.match(/color:(\s)*(?:blue|#00f)/g) || []
      expect(stylesOccurrence.length).toBe(1)

      const browser = await next.browser('/use-flush-effect/styled-jsx')
      await retry(async () => {
        const text = await browser
          .waitForElementByCss('style#__jsx-900f996af369fc74', {
            state: 'attached',
          })
          .text()
        expect(text).toMatch(/(?:blue|#00f)/)
      })
      await retry(async () => {
        const text = await browser
          .waitForElementByCss('style#__jsx-8b0811664c4e575e', {
            state: 'attached',
          })
          .text()
        expect(text).toMatch(/red/)
      })
    })

    describe('<RouteAnnouncer />', () => {
      it('should not have the initial route announced', async () => {
        const browser = await next.browser('/')
        const title = await browser
          .waitForElementByCss('#__next-route-announcer__', {
            state: 'attached',
          })
          .text()

        expect(title).toBe('')
      })
    })

    it('should not have invalid config warning', async () => {
      await next.render('/')
      expect(next.cliOutput).not.toContain('not exist in this version')
    })
  })
}
