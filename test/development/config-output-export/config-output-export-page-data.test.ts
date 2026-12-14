import { nextTestSetup } from 'e2e-utils'
import {
  waitForRedbox,
  waitForNoRedbox,
  getRedboxHeader,
} from 'next-test-utils'
import { reactDependencies } from '../config-output-export-test-utils'

const blogIsr = `export default function Blog({ posts }) {
        return posts.map(p => (<div key={p}>{p}</div>))
       }

       export async function getStaticProps() {
        return {
         props: { posts: ["my isr post"] },
         revalidate: 10,
        }
       }`

const blogGspRevalidateFalse = `export default function Blog({ posts }) {
        return posts.map(p => (<div key={p}>{p}</div>))
       }

       export async function getStaticProps() {
        return {
         props: { posts: ["my gsp post"] },
         revalidate: false,
        }
       }`

const blogGspNoRevalidate = `export default function Blog({ posts }) {
        return posts.map(p => (<div key={p}>{p}</div>))
       }

       export async function getStaticProps() {
        return {
         props: { posts: ["my gsp post"] },
        }
       }`

const blogGssp = `export default function Blog({ posts }) {
        return posts.map(p => (<div key={p}>{p}</div>))
       }

       export async function getServerSideProps() {
         return {
           props: { posts: ["my ssr post"] },
         }
       }`

describe('config-output-export', () => {
  describe('getStaticProps with revalidate 10 (ISR)', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      overrideFiles: {
        'pages/blog.js': blogIsr,
      },
    })

    it('should error with getStaticProps and revalidate 10 seconds (ISR)', async () => {
      const browser = await next.browser('/blog')
      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        'ISR cannot be used with "output: export".'
      )
      expect(next.cliOutput).toContain(
        'ISR cannot be used with "output: export".'
      )
    })
  })

  describe('getStaticProps with revalidate false', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      overrideFiles: {
        'pages/blog.js': blogGspRevalidateFalse,
      },
    })

    it('should work with getStaticProps and revalidate false', async () => {
      const browser = await next.browser('/blog')
      await waitForNoRedbox(browser)
    })
  })

  describe('getStaticProps without revalidate', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      overrideFiles: {
        'pages/blog.js': blogGspNoRevalidate,
      },
    })

    it('should work with getStaticProps and without revalidate', async () => {
      const browser = await next.browser('/blog')
      await waitForNoRedbox(browser)
    })
  })

  describe('getServerSideProps', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      overrideFiles: {
        'pages/blog.js': blogGssp,
      },
    })

    it('should error with getServerSideProps without fallback', async () => {
      const browser = await next.browser('/blog')
      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        'getServerSideProps cannot be used with "output: export".'
      )
      expect(next.cliOutput).toContain(
        'getServerSideProps cannot be used with "output: export".'
      )
    })
  })
})
