// Run against dist/docs after copy_docs: JSX links are now Markdown links and
// each router has only the headings a reader can actually navigate to.
import { readFileSync, readdirSync } from 'node:fs'
import { join, posix, sep } from 'node:path'
import GithubSlugger from 'github-slugger'
import { toString } from 'mdast-util-to-string'
import remarkFrontmatter from 'remark-frontmatter'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'

const root = process.argv[2]
const parser = unified().use(remarkParse).use(remarkFrontmatter).use(remarkGfm)
const headings = new Map()
const links = []
const files = readdirSync(root, { recursive: true }).filter((file) =>
  file.endsWith('.md')
)
for (const file of [...files, 'llms.txt']) {
  const from = file.split(sep).join('/')
  const anchors = new Set(['top'])
  headings.set(from, anchors)
  const slugger = new GithubSlugger()
  const tree = parser.parse(readFileSync(join(root, file), 'utf8'))
  visit(tree, (node) => {
    if (node.type === 'heading') {
      anchors.add(slugger.slug(toString(node, { includeHtml: false })))
    } else if (['link', 'definition', 'image'].includes(node.type)) {
      if (!/^(?:[a-z][\w+.-]*:|\/\/)/i.test(node.url)) {
        links.push({ from, line: node.position.start.line, url: node.url })
      }
    }
  })
}

let failures = 0
for (const { from, line, url } of links) {
  const hash = url.indexOf('#')
  const path = (hash < 0 ? url : url.slice(0, hash)).split('?')[0]
  let reason
  try {
    const file = decodeURIComponent(path)
    const target = file
      ? posix.normalize(posix.join(posix.dirname(from), file))
      : from
    const anchors = headings.get(target)
    const fragment = hash < 0 ? '' : decodeURIComponent(url.slice(hash + 1))
    if (file.startsWith('/') || !anchors) reason = 'missing bundled file'
    else if (fragment && !anchors.has(fragment)) reason = 'missing heading'
  } catch (error) {
    if (!(error instanceof URIError)) throw error
    reason = 'invalid URL encoding'
  }
  if (reason) {
    console.error(`${from}:${line}: ${reason}: ${url}`)
    failures++
  }
}
console.log(
  `Checked ${links.length} local links in ${files.length} pages and llms.txt`
)
if (failures) process.exitCode = 1
