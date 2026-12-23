// Rewrite destinations in the copy shipped with npm. The website's MDX keeps
// its public URLs. Both file lists are relative to dist/docs, including the
// messages/ prefix on error pages.
const { posix } = require('path')

// Only docs source paths have ordering prefixes. Error slugs are public names.
function bundledDocPath(sourcePath) {
  const path = sourcePath.replaceAll('\\', '/').replace(/\.mdx$/, '.md')
  return path.startsWith('messages/') ? path : path.replace(/(^|\/)\d+-/g, '$1')
}

async function createDocLinkRewriter(files, { mdx = true } = {}) {
  const { unified } = await import('unified')
  const { default: remarkParse } = await import('remark-parse')
  const parser = unified().use(remarkParse)
  if (mdx) parser.use((await import('remark-mdx')).default)

  const pages = new Set()
  for (const source of files) {
    const file = bundledDocPath(source)
    if (pages.has(file)) throw new Error('Duplicate bundled docs path: ' + file)
    pages.add(file)
  }

  return function rewrite(source, current) {
    if (!source.includes('/')) return source
    const from = bundledDocPath(current)
    const frontmatter =
      source.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)?.[0] ?? ''
    const body = source.slice(frontmatter.length)
    const edits = []
    function edit(url, offset) {
      // Site-root paths resolve against the filesystem root in a local copy.
      // Keep protocol-relative URLs pointing at their original host.
      if (!url.startsWith('/') || url.startsWith('//')) return
      // Leave the original query, fragment, title and quoting untouched.
      const pathname = url.split(/[?#]/, 1)[0]
      const docs = /^\/docs(?:\/(.*?))?\/?$/.exec(pathname)
      const slug = docs?.[1] || ''
      const file =
        docs &&
        [slug + '.md', posix.join(slug, 'index.md')].find((candidate) =>
          pages.has(candidate)
        )
      const replacement = file
        ? posix.relative(posix.dirname(from), file)
        : 'https://nextjs.org' + pathname
      if (body.startsWith(pathname, offset))
        edits.push([offset, offset + pathname.length, replacement])
    }
    function visit(node) {
      const start = node.position.start.offset
      const end = node.position.end.offset
      if (node.type === 'link' || node.type === 'definition') {
        // Skip over the label: the URL may also appear in its text or title.
        const afterLabel = node.children?.at(-1)?.position.end.offset ?? start
        const tail = body.slice(afterLabel, end)
        const prefix =
          node.type === 'link'
            ? tail.match(/^(?:\[)?\]\(\s*<?/)
            : tail.match(/^\[(?:\\[\s\S]|[^\\\]])*\]:\s*<?/)
        if (prefix) edit(node.url, afterLabel + prefix[0].length)
      }
      for (const attr of node.attributes ?? []) {
        if (attr.name !== 'href' || typeof attr.value !== 'string') continue
        const at = attr.position.start.offset
        const prefix = body
          .slice(at, attr.position.end.offset)
          .match(/^href\s*=\s*["']/)
        if (prefix) edit(attr.value, at + prefix[0].length)
      }
      for (const child of node.children ?? []) visit(child)
    }
    visit(parser.parse(body))
    let text = body
    for (const [start, end, replacement] of edits.sort((a, b) => b[0] - a[0])) {
      text = text.slice(0, start) + replacement + text.slice(end)
    }
    return frontmatter + text
  }
}

module.exports = { bundledDocPath, createDocLinkRewriter }
