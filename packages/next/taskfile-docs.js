// Turns a docs page written for nextjs.org (MDX) into the Markdown that ships
// in `dist/docs`. The website resolves these constructs when it renders a
// page; a reader of the bundled file sees them as text, so they are resolved
// here instead:
//
// - `<AppOnly>` / `<PagesOnly>`: only the content for the file's own router.
// - `<AgentsOnly>`: its content. The website renders nothing for it, so the
//   bundled file and the `.md` pages are where it is read.
// - Pages that share another page's content (`source:` in the frontmatter):
//   the shared content, resolved for the router of the file that points at it.
// - Paired TypeScript and JavaScript samples: the TypeScript one.
// - `<Image>` and `<Video>`: a Markdown image or link.
// - Website-only layout (`<FixCardGrid>`, `<FixCard>`, `<Check>`, `<Cross>`,
//   a styled wrapper `<div>`, an empty anchor `<span>`, MDX comments): the
//   text they carry.
// - A page's related links, or a section's child links, below its body.
//
const { basename, dirname } = require('path').posix
const { load, JSON_SCHEMA } = require('js-yaml')
const { bundledDocPath } = require('./taskfile-doc-links')

/** The router a bundled file belongs to, from its path under the docs root. */
function routerOf(relativePath) {
  const top = relativePath.split(/[/\\]/)[0]
  if (/^(\d+-)?app$/.test(top)) return 'app'
  if (/^(\d+-)?pages$/.test(top)) return 'pages'
  return null
}

/** `01-app/02-guides/forms.mdx` as the path pages refer to it by: `app/guides/forms`. */
function docsPath(relativePath) {
  return bundledDocPath(relativePath).replace(/\.md$/, '')
}

/** `---` frontmatter and what follows it. */
function splitFrontmatter(source) {
  const match = source.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/)
  return match
    ? { frontmatter: match[0], body: source.slice(match[0].length) }
    : { frontmatter: '', body: source }
}

function metadata(frontmatter) {
  const yaml = frontmatter.replace(/^---\r?\n|\r?\n---(?:\r?\n)?$/g, '')
  return load(yaml, { schema: JSON_SCHEMA }) ?? {}
}

/** Use the navigation title on links, as next-site does. */
function describe(source, href) {
  const { title, nav_title, description, version } = metadata(
    splitFrontmatter(source).frontmatter
  )
  if (String(version).trim().toLowerCase() === 'draft') return null
  return { title: nav_title || title, description, href }
}

const isJsx = (node) =>
  node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement'

/** A JSX attribute's value when it is a plain string, or null. */
function attribute(node, name) {
  const found = (node.attributes ?? []).find(
    (entry) => entry.type === 'mdxJsxAttribute' && entry.name === name
  )
  return found && typeof found.value === 'string' ? found.value : null
}

/** A string or template literal's value, or undefined for anything that needs evaluating. */
function literal(node) {
  if (node?.type === 'Literal') return node.value
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked
  }
  return undefined
}

/**
 * The lines of a `<FixCard>`'s code, from `snippets={[{ text: '…' }, …]}`.
 * Read from the expression remark-mdx has already parsed, so only each
 * snippet's own `text` counts (not the `text` of its highlighted `parts`), and
 * the parser has resolved quotes and escapes. Anything that is not a literal
 * fails the build rather than dropping code from the page.
 */
function snippetLines(node, title) {
  const found = (node.attributes ?? []).find(
    (entry) => entry.type === 'mdxJsxAttribute' && entry.name === 'snippets'
  )
  if (!found) return []
  const array = found.value?.data?.estree?.body[0]?.expression
  if (array?.type !== 'ArrayExpression') {
    throw new Error(`<FixCard title="${title}">: snippets is not an array`)
  }
  return array.elements.map((element) => {
    const text = (element?.properties ?? []).find(
      (property) => property.type === 'Property' && property.key.name === 'text'
    )
    const value = literal(text?.value)
    if (typeof value !== 'string') {
      throw new Error(
        `<FixCard title="${title}">: a snippet's text is not a string`
      )
    }
    return value
  })
}

const text = (value) => ({ type: 'text', value })
const paragraph = (children) => ({ type: 'paragraph', children })
const link = (label, url) => ({ type: 'link', url, children: [text(label)] })

/**
 * A `<FixCard>` the way nextjs.org renders it as Markdown: its group and its
 * title linked to its section, then its lines of code.
 */
function fixCard(node) {
  const title = attribute(node, 'title')
  const href = attribute(node, 'href')
  const group = attribute(node, 'group')
  if (!title) throw new Error('<FixCard> without a title')
  const snippets = snippetLines(node, title)
  const label = group ? `${group[0].toUpperCase()}${group.slice(1)}: ` : ''
  const heading = paragraph([
    ...(label ? [text(label)] : []),
    href ? link(title, href) : text(title),
  ])
  return snippets.length
    ? [heading, { type: 'code', value: snippets.join('\n') }]
    : [heading]
}

// The docs site serves root-relative media from its public Blob store.
// Without a configured store, keep the description instead of a broken link.
function mediaUrl(src) {
  if (!src || !src.startsWith('/') || src.startsWith('//')) return src
  const host = process.env.NEXT_PUBLIC_VERCEL_IMAGE_BLOB_STORE
  return host ? `https://${host}${src}` : null
}

// The Markdown image's alt is plain text; its fallback can retain inline code.
const plainText = (nodes) =>
  nodes.map((n) => n.value ?? n.alt ?? plainText(n.children ?? [])).join('')

/** Keep the image description and the visible caption separate. */
function image(node, inline) {
  const alt = attribute(node, 'alt')
  if (alt === null) {
    throw new Error(
      '<Image> requires a string alt attribute (use alt="" for a decorative image)'
    )
  }
  const source = attribute(node, 'srcLight') || attribute(node, 'src')
  const caption = attribute(node, 'caption')
  if (!source && !alt && !caption) {
    throw new Error('<Image> without a source, alt text, or caption')
  }
  const src = mediaUrl(source)
  const children = inline(alt)
  const media = []
  if (src) media.push({ type: 'image', alt: plainText(children), url: src })
  else if (alt) media.push({ type: 'emphasis', children })

  if (!caption) return media
  const label = inline(caption)
  if (node.type === 'mdxJsxFlowElement') {
    return [...media.map((item) => paragraph([item])), paragraph(label)]
  }
  return media.length ? [...media, text(' '), ...label] : label
}

/** Link to the video even if the author did not supply a caption. */
function video(node) {
  const source = attribute(node, 'src')
  if (!source) throw new Error('<Video> without a src')
  const src = mediaUrl(source)
  const caption = attribute(node, 'caption')
  return [src ? link(caption || 'Video', src) : text(caption || source)]
}

/** A note to docs authors, written as an MDX comment. */
const isComment = (node) =>
  (node.type === 'mdxFlowExpression' || node.type === 'mdxTextExpression') &&
  /^\s*\/\*[\s\S]*\*\/\s*$/.test(node.value ?? '')

const isPaired = (node) =>
  node?.type === 'code' && /(^|\s)switcher(\s|$)/.test(node.meta ?? '')

const isIndex = (path) => /^index\.mdx?$/.test(basename(path))
const order = (name) => Number(name.match(/^(\d+)-/)?.[1] ?? Infinity)

/**
 * The pages directly under a section page (`…/index.mdx`), in the order they
 * sit on disk, as `{ title, description, href }`. `files` is every docs file's
 * path under the docs root, and `read(file)` returns its source. Empty for a
 * file that is not a section page.
 */
function childPages(relativePath, files, read) {
  const page = relativePath.replaceAll('\\', '/')
  if (!isIndex(page)) return []
  const section = dirname(page)
  return files
    .flatMap((file) => {
      const path = file.replaceAll('\\', '/')
      // A nested index represents its folder in the parent section.
      const entry = isIndex(path) ? dirname(path) : path
      if (path === page || !/\.mdx?$/.test(path) || dirname(entry) !== section)
        return []
      return [{ file, name: basename(entry) }]
    })
    .sort(
      ({ name: a }, { name: b }) =>
        order(a) - order(b) || (a < b ? -1 : a > b ? 1 : 0)
    )
    .map(({ file }) =>
      describe(
        read(file) ?? '',
        '/docs/' + docsPath(file).replace(/\/index$/, '')
      )
    )
    .filter((page) => page?.title)
}

/** Child pages as nextjs.org lists them in a section page's Markdown. */
const linkList = (children) =>
  children
    .map(
      ({ title, description, href }) =>
        `- [${title}](${href})${description ? `: ${description}` : ''}`
    )
    .join('\n')

// Native HTML that the bundled docs intentionally retain. New components
// must define their Markdown representation before they can enter the bundle.
const nativeTags = new Set(
  'br details div span summary sup table tbody td th thead tr'.split(' ')
)

// MDX indents children of JSX. In Markdown, four spaces would turn examples
// inside an HTML table into an indented code block containing literal fences.
function nativeHtml(node, parent, state, info) {
  if (node.openTag.endsWith('/>') || node.name === 'br') return node.openTag
  const close = '</' + node.name + '>'
  if (!node.children.length) return node.openTag + close
  if (node.type === 'mdxJsxTextElement')
    return node.openTag + state.containerPhrasing(node, info) + close
  if (
    node.position.start.line === node.position.end.line &&
    node.children.length === 1 &&
    node.children[0].type === 'paragraph'
  ) {
    return (
      node.openTag + state.containerPhrasing(node.children[0], info) + close
    )
  }
  return [node.openTag, state.containerFlow(node, info), close].join('\n\n')
}

// Resolve website constructs in their parent, so a flow element becomes blocks
// and an inline element remains part of its sentence or table cell.
function resolveBody(tree, router, body, inline) {
  const handlers = {
    AppOnly: (n) => (router === 'pages' ? [] : walk(n)),
    PagesOnly: (n) => (router === 'app' ? [] : walk(n)),
    AgentsOnly: walk,
    FixCardGrid: walk,
    FixCard: fixCard,
    Image: (node) => image(node, inline),
    Video: video,
    Check: () => [text('✓')],
    Cross: () => [text('✗')],
  }

  let changes = 0
  function resolve(node) {
    if (isComment(node) || node.type === 'mdxjsEsm') return []
    if (isJsx(node)) {
      if (Object.hasOwn(handlers, node.name)) {
        const nodes = handlers[node.name](node)
        return node.type === 'mdxJsxFlowElement' &&
          ['text', 'image', 'link', 'emphasis'].includes(nodes[0]?.type)
          ? [paragraph(nodes)]
          : nodes
      }
      const hasOnly = (name) => node.attributes.every((a) => a.name === name)
      if (node.name === 'span' && !node.children.length && hasOnly('id'))
        return []
      if (
        ['div', 'span'].includes(node.name) &&
        node.attributes.length &&
        hasOnly('style')
      )
        return walk(node)
      if (!nativeTags.has(node.name))
        throw new Error(
          'No bundled Markdown conversion for <' + node.name + '>'
        )
      // The parser located the last attribute, including any quoted '>'.
      const after =
        node.attributes.at(-1)?.position.end.offset ??
        node.position.start.offset
      node.openTag = body.slice(
        node.position.start.offset,
        body.indexOf('>', after) + 1
      )
    } else if (
      node.type === 'mdxTextExpression' ||
      node.type === 'mdxFlowExpression'
    ) {
      throw new Error(
        'No bundled Markdown conversion for expression: ' + node.value
      )
    }
    return null
  }

  function walk(parent) {
    let availableTs = 0
    let removedInline = false
    const out = []
    for (const node of parent.children) {
      const before = changes
      // Only adjacent switcher siblings form a group: ts, ts, js, js is valid.
      if (!isPaired(node)) availableTs = 0
      else {
        changes++
        if (/^tsx?$/.test(node.lang)) availableTs++
        if (/^jsx?$/.test(node.lang) && availableTs > 0) {
          availableTs--
          continue
        }
        node.meta =
          node.meta.replace(/(^|\s+)switcher(?=\s|$)/, '').trim() || null
      }

      let nodes = resolve(node)
      if (nodes !== null) changes++
      else {
        if (node.children) node.children = walk(node)
        nodes = [node]
      }
      if (!nodes.length) {
        if (
          node.type === 'mdxJsxTextElement' ||
          node.type === 'mdxTextExpression'
        )
          removedInline = true
        continue
      }
      const last = out.at(-1)
      if (removedInline && nodes[0].type === 'text') {
        if (
          !last &&
          (parent.type === 'paragraph' || parent.type === 'heading')
        ) {
          // A separator after a discarded prefix would serialize as &#x20;.
          nodes[0].value = nodes[0].value.trimStart()
        } else if (last?.type === 'text' && /^[\s.,;:)]/.test(nodes[0].value)) {
          last.value = last.value.replace(/ $/, '')
        }
      }
      removedInline = false

      if (parent === tree && changes === before) {
        // Pass untouched top-level Markdown straight through the writer.
        const { start, end } = node.position
        out.push({
          type: 'html',
          value: body.slice(start.offset - start.column + 1, end.offset),
        })
      } else out.push(...nodes)
    }
    if (removedInline && out.at(-1)?.type === 'text')
      out.at(-1).value = out.at(-1).value.trimEnd()
    return out
  }
  tree.children = walk(tree)
  return changes ? tree : null
}

/**
 * Loads the MDX parser and returns `toMarkdown(source, options)`: a docs page
 * as the Markdown that ships in the package.
 *
 * `relativePath` is the file's path under the docs root (`01-app/…`). For a
 * page that shares another page's content, `readSource(path)` returns that
 * page's MDX (`path` as written in the frontmatter, `app/guides/forms`), or
 * null when it cannot be found. `children` are the pages under a section page
 * (see `childPages`), listed unless the frontmatter defines `related`.
 */
async function createConverter() {
  // ESM-only packages, used at build time and never shipped.
  const [
    { unified },
    { default: parse },
    { default: mdx },
    { default: gfm },
    { default: stringify },
  ] = await Promise.all([
    import('unified'),
    import('remark-parse'),
    import('remark-mdx'),
    import('remark-gfm'),
    import('remark-stringify'),
  ])
  const parser = unified().use(parse).use(gfm).use(mdx)
  const writer = unified()
    .use(gfm)
    .use(stringify, {
      handlers: {
        mdxJsxTextElement: nativeHtml,
        mdxJsxFlowElement: nativeHtml,
      },
      bullet: '-',
      fences: true,
      emphasis: '_',
      listItemIndent: 'one',
    })
  // Some fallback captions contain authored inline Markdown, e.g. `src`.
  const plain = unified().use(parse)
  const inline = (label) => {
    const nodes = plain.parse(label).children
    return nodes.length === 1 && nodes[0].type === 'paragraph'
      ? nodes[0].children
      : [text(label)]
  }
  function convertBody(body, router) {
    const tree = resolveBody(parser.parse(body), router, body, inline)
    if (!tree) return body
    const markdown = writer.stringify(tree)
    if (!markdown.trim()) return ''
    return (
      (body.startsWith('\n') ? '\n' : '') +
      (body.endsWith('\n') ? markdown : markdown.trimEnd())
    )
  }

  return function toMarkdown(
    source,
    { relativePath = '', readSource, children = [] } = {}
  ) {
    const router = routerOf(relativePath)
    const { frontmatter, body } = splitFrontmatter(source)
    const { source: shared, related } = metadata(frontmatter)
    const sharedSource = shared && readSource ? readSource(shared) : null
    if (shared && sharedSource == null) {
      throw new Error(relativePath + ': missing shared page ' + shared)
    }
    const converted = convertBody(
      sharedSource != null ? splitFrontmatter(sharedSource).body : body,
      router
    )
    // Explicit related pages take precedence over a section's children, even
    // when the section already has prose above its navigation.
    const links = related
      ? (related.links ?? []).map((slug) => {
          const target = readSource?.(slug)
          if (!target)
            throw new Error(relativePath + ': missing related page ' + slug)
          const page = describe(target, '/docs/' + slug)
          if (!page?.title)
            throw new Error(
              relativePath +
                ': related page has no public navigation title: ' +
                slug
            )
          return page
        })
      : children
    if (!links.length) return frontmatter + converted
    const navigation = [
      related?.title && '## ' + related.title,
      related?.description,
      linkList(links),
    ]
      .filter(Boolean)
      .join('\n\n')
    return (
      frontmatter +
      (converted.trim() ? converted.trimEnd() + '\n\n' : '\n') +
      navigation +
      '\n'
    )
  }
}

module.exports = { createConverter, childPages, routerOf, docsPath }
