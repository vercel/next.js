import { nextTestSetup } from 'e2e-utils'
import {
  waitForRedbox,
  waitForNoRedbox,
  getRedboxHeader,
} from 'next-test-utils'
import { reactDependencies } from '../config-output-export-test-utils'

const postsSlug = (fallback: string) =>
  `export default function Post(props) {
        return <h1>Hello from {props.slug}</h1>
       }

       export async function getStaticPaths({ params }) {
         return {
           paths: [
             { params: { slug: 'one' } },
           ],
           fallback: ${fallback},
         }
       }

       export async function getStaticProps({ params }) {
        return {
         props: { slug: params.slug },
        }
       }`

describe('config-output-export', () => {
  describe('getStaticPaths with fallback true', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      overrideFiles: {
        'pages/posts/[slug].js': postsSlug('true'),
      },
    })

    it('should error with getStaticPaths and fallback true', async () => {
      const browser = await next.browser('/posts/one')
      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        'getStaticPaths with "fallback: true" cannot be used with "output: export".'
      )
      expect(next.cliOutput).toContain(
        'getStaticPaths with "fallback: true" cannot be used with "output: export".'
      )
    })
  })

  describe('getStaticPaths with fallback blocking', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      overrideFiles: {
        'pages/posts/[slug].js': postsSlug("'blocking'"),
      },
    })

    it('should error with getStaticPaths and fallback blocking', async () => {
      const browser = await next.browser('/posts/one')
      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        'getStaticPaths with "fallback: blocking" cannot be used with "output: export".'
      )
      expect(next.cliOutput).toContain(
        'getStaticPaths with "fallback: blocking" cannot be used with "output: export".'
      )
    })
  })

  describe('getStaticPaths with fallback false', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      overrideFiles: {
        'pages/posts/[slug].js': postsSlug('false'),
      },
    })

    it('should work with getStaticPaths and fallback false', async () => {
      const browser = await next.browser('/posts/one')
      const h1 = await browser.elementByCss('h1')
      expect(await h1.text()).toContain('Hello from one')
      await waitForNoRedbox(browser)
    })
  })
})
