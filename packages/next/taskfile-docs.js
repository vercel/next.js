// Turns a docs page written for nextjs.org (MDX) into the Markdown that ships
// in `dist/docs`. The website resolves these constructs when it renders a
// page; a reader of the bundled file sees them as text, so they are resolved
// here instead:
//
// - `<AppOnly>` / `<PagesOnly>`: only the content for the file's own router.
// - Pages that share another page's content (`source:` in the frontmatter):
//   the shared content, resolved for the router of the file that points at it.
// - Paired TypeScript and JavaScript samples: the TypeScript one.
// - `<Image>` and `<Video>`: a Markdown image or link.
// - Website-only layout (`<FixCardGrid>`, `<FixCard>`, `<Check>`, `<Cross>`,
//   a styled wrapper `<div>`, an empty anchor `<span>`, MDX comments): the
//   text they carry.
// - A page's related links, or a section's child links, below its body.
//
// The page is parsed as MDX and the tree is used for positions only: each
// construct is cut out of, or replaced in, the original text. Matching these by
// pattern goes wrong per shape (a tag inside a sentence, inside a table cell,
// nested, or written `</PagesOnly >`), and re-serializing the tree would
// reformat every table and list. This is the approach nextjs.org's own
// Markdown output takes. Code blocks are never changed, apart from the fence
// line of a paired sample.

const { load, JSON_SCHEMA } = require('js-yaml')
const { bundledDocPath } = require('./taskfile-doc-links')

const KEPT_BY_ROUTER = { app: 'AppOnly', pages: 'PagesOnly' }
const ROUTER_TAGS = new Set(['AppOnly', 'PagesOnly'])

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
  const lines = [`${label}${href ? `[${title}](${href})` : title}`]
  if (snippets.length) lines.push('', '```', ...snippets, '```')
  return lines.join('\n')
}

// The docs site serves root-relative media from its public Blob store.
// Without a configured store, keep the description instead of a broken link.
function mediaUrl(src) {
  if (!src || !src.startsWith('/') || src.startsWith('//')) return src
  const host = process.env.NEXT_PUBLIC_VERCEL_IMAGE_BLOB_STORE
  return host ? `https://${host}${src}` : null
}

/** An `<Image>` as a Markdown image that opens, with its alt text. */
function image(node) {
  const alt = attribute(node, 'alt') ?? ''
  const src = mediaUrl(attribute(node, 'srcLight') ?? attribute(node, 'src'))
  if (src) return `![${alt}](${src})`
  return alt ? `_${alt}_` : ''
}

/** A `<Video>` as a link to it, labelled with its caption. */
function video(node) {
  const src = mediaUrl(attribute(node, 'src'))
  const caption = attribute(node, 'caption')
  return src && caption ? `[${caption}](${src})` : (caption ?? '')
}

/** A note to docs authors, written as an MDX comment. */
const isComment = (node) =>
  (node.type === 'mdxFlowExpression' || node.type === 'mdxTextExpression') &&
  /^\s*\/\*[\s\S]*\*\/\s*$/.test(node.value ?? '')

const isPaired = (node) =>
  node?.type === 'code' && /(^|\s)switcher(\s|$)/.test(node.meta ?? '')

/**
 * The pages directly under a section page (`…/index.mdx`), in the order they
 * sit on disk, as `{ title, description, href }`. `files` is every docs file's
 * path under the docs root, and `read(file)` returns its source. Empty for a
 * file that is not a section page.
 */
function childPages(relativePath, files, read) {
  const parts = relativePath.split(/[/\\]/)
  if (!/^index\.mdx?$/.test(parts.pop())) return []
  const depth = parts.length
  const inSection = (file) => {
    const other = file.split(/[/\\]/)
    if (!parts.every((part, i) => other[i] === part)) return false
    const rest = other.slice(depth)
    return rest.length === 1
      ? !/^index\.mdx?$/.test(rest[0]) && /\.mdx?$/.test(rest[0])
      : rest.length === 2 && /^index\.mdx?$/.test(rest[1])
  }
  return files
    .filter(inSection)
    .sort((a, b) => {
      // Order numbered entries by their prefix; all other directory entries
      // follow in filename order, like the site's navigation.
      const left = a.split(/[/\\]/)[depth]
      const right = b.split(/[/\\]/)[depth]
      const order = (entry) => Number(entry.match(/^(\d+)-/)?.[1] ?? Infinity)
      return (
        order(left) - order(right) || (left < right ? -1 : left > right ? 1 : 0)
      )
    })
    .map((file) =>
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

/**
 * The body of a page as Markdown. `router` is `'app'`, `'pages'` or `null`
 * (a page that belongs to neither keeps both routers' content).
 */
function convertBody(parse, body, router) {
  const tree = parse(body)
  // Cuts and replacements against `body`, by offset. They never overlap: a
  // removed node is not walked into.
  const edits = []
  const start = (node) => node.position.start.offset
  const end = (node) => node.position.end.offset
  const lineStart = (offset) => body.lastIndexOf('\n', offset - 1) + 1
  const fromLine = (node, prefix = /^[ \t]*$/) => {
    const at = lineStart(start(node))
    return prefix.test(body.slice(at, start(node))) ? at : start(node)
  }
  // When a whole line disappears its quote markers go with it. A replacement
  // on that line, such as an image, keeps the markers around its new text.
  const wrapperPrefix = /^[ \t>]*$/
  const afterNewline = (at) =>
    at + (body.startsWith('\r\n', at) ? 2 : body[at] === '\n' ? 1 : 0)

  const closingLines = new Set()

  /** Remove a block and the blank line after it. */
  const removeFlow = (node) => {
    const from = fromLine(node, wrapperPrefix)
    let to = afterNewline(end(node))
    // A blank line ends a blockquote. Keep it so the next paragraph stays out.
    // A kept wrapper already removes the blank line after its last child.
    if (!closingLines.has(to) && !body.slice(from, start(node)).includes('>')) {
      to = afterNewline(to)
    }
    edits.push({ start: from, end: to, text: '' })
  }
  /** Remove something inside a sentence, without leaving a doubled space or one before punctuation. */
  const removeText = (node) => {
    let from = start(node)
    const to = end(node)
    const after = body[to]
    if (
      body[from - 1] === ' ' &&
      (after === undefined || /[ \n.,;:)]/.test(after))
    ) {
      from--
    }
    edits.push({ start: from, end: to, text: '' })
  }
  /** Keep what is inside a tag and drop the tag itself. */
  const unwrap = (node) => {
    const children = node.children ?? []
    if (children.length === 0) {
      if (node.type === 'mdxJsxFlowElement') removeFlow(node)
      else removeText(node)
      return
    }
    const first = start(children[0])
    const last = end(children.at(-1))
    if (node.type === 'mdxJsxFlowElement') {
      // The opening tag's lines, up to the line the content starts on.
      const contentLine = lineStart(first)
      edits.push({
        start:
          contentLine > start(node)
            ? fromLine(node, wrapperPrefix)
            : fromLine(node),
        end: contentLine > start(node) ? contentLine : first,
        text: '',
      })
      // From the end of the content's last line through the closing tag's line.
      const closing = afterNewline(last)
      closingLines.add(closing)
      edits.push({
        start: closing,
        end: afterNewline(end(node)),
        text: '',
      })
    } else {
      edits.push({ start: start(node), end: first, text: '' })
      edits.push({ start: last, end: end(node), text: '' })
    }
  }
  /** Replace a block with Markdown, at the start of its line. */
  const replaceFlow = (node, text) => {
    if (text === '') removeFlow(node)
    else edits.push({ start: fromLine(node), end: end(node), text })
  }
  const replace = (node, text) => {
    if (node.type === 'mdxJsxFlowElement') replaceFlow(node, text)
    else edits.push({ start: start(node), end: end(node), text })
  }
  const indentOf = (offset) =>
    body.slice(lineStart(offset)).match(/^ */)[0].length
  /**
   * Text that was indented under a wrapper loses that indentation with it:
   * as many spaces as the wrapper's content sits in from the wrapper itself,
   * counted by line so nested wrappers add up. A wrapper that did not indent
   * its content changes nothing, and neither does a code block that is not
   * indented with the rest: its leading spaces are its own.
   */
  const indents = new Map()
  const dedent = (node) => {
    const children = node.children ?? []
    if (children.length === 0) return
    const base = indentOf(start(node))
    const width = indentOf(start(children[0])) - base
    if (width <= 0) return
    const skipped = []
    const findCode = (parent) => {
      for (const child of parent.children ?? []) {
        if (child.type !== 'code') findCode(child)
        else if (indentOf(start(child)) < base + width) {
          skipped.push([lineStart(start(child)), end(child)])
        }
      }
    }
    findCode(node)
    const to = end(children.at(-1))
    for (
      let at = lineStart(start(children[0])) - 1;
      at !== -1 && at < to;
      at = body.indexOf('\n', at + 1)
    ) {
      const line = at + 1
      if (skipped.some(([from, until]) => line >= from && line <= until)) {
        continue
      }
      indents.set(line, (indents.get(line) ?? 0) + width)
    }
  }

  // TypeScript samples whose JavaScript twin has been dropped.
  const taken = new Set()
  const walk = (parent) => {
    const children = parent.children ?? []
    for (let i = 0; i < children.length; i++) {
      const node = children[i]

      if (isComment(node)) {
        if (node.type === 'mdxFlowExpression') removeFlow(node)
        else removeText(node)
        continue
      }

      if (node.type === 'code') {
        if (!isPaired(node)) continue
        if (/^jsx?$/.test(node.lang ?? '')) {
          // The TypeScript sample this one repeats: the nearest one in the
          // samples directly above that has no twin yet. Pairs are usually
          // written ts, js; some pages write ts, ts, js, js.
          let twin = null
          for (let j = i - 1; j >= 0 && isPaired(children[j]); j--) {
            const above = children[j]
            if (/^tsx?$/.test(above.lang ?? '') && !taken.has(above)) {
              twin = above
              break
            }
          }
          if (twin) {
            taken.add(twin)
            // With the blank line before it.
            edits.push({
              start: end(children[i - 1]),
              end: end(node),
              text: '',
            })
            continue
          }
        }
        // Only the fence line changes: the code is untouched.
        const lineEnd = body.indexOf('\n', start(node))
        const fence = body.slice(
          start(node),
          lineEnd === -1 ? end(node) : lineEnd
        )
        edits.push({
          start: start(node),
          end: start(node) + fence.length,
          text: fence.replace(/\s+switcher(?=\s|$)/, ''),
        })
        continue
      }

      if (!isJsx(node)) {
        walk(node)
        continue
      }

      if (ROUTER_TAGS.has(node.name)) {
        if (router && KEPT_BY_ROUTER[router] !== node.name) {
          if (node.type === 'mdxJsxFlowElement') removeFlow(node)
          else removeText(node)
        } else {
          unwrap(node)
          walk(node)
        }
        continue
      }
      if (node.name === 'FixCardGrid') {
        // Its cards are indented under it; as Markdown they start the line.
        const cards = (node.children ?? [])
          .filter((child) => child.name === 'FixCard')
          .map(fixCard)
          .filter(Boolean)
        replaceFlow(node, cards.join('\n\n'))
        continue
      }
      if (node.name === 'FixCard') {
        replace(node, fixCard(node))
        continue
      }
      if (node.name === 'Image') {
        replace(node, image(node))
        continue
      }
      if (node.name === 'Video') {
        replace(node, video(node))
        continue
      }
      if (node.name === 'Check' || node.name === 'Cross') {
        replace(node, node.name === 'Check' ? '✓' : '✗')
        continue
      }
      // An anchor the website keeps for old links: nothing to read.
      if (
        node.name === 'span' &&
        (node.children ?? []).length === 0 &&
        (node.attributes ?? []).every((entry) => entry.name === 'id')
      ) {
        if (node.type === 'mdxJsxFlowElement') removeFlow(node)
        else removeText(node)
        continue
      }
      // A wrapper that only carries inline CSS: keep what is inside it.
      if (
        (node.name === 'div' || node.name === 'span') &&
        (node.attributes ?? []).length > 0 &&
        node.attributes.every((entry) => entry.name === 'style')
      ) {
        unwrap(node)
        if (node.type === 'mdxJsxFlowElement') dedent(node)
        walk(node)
        continue
      }
      if (node.name && /^[A-Z]/.test(node.name)) {
        throw new Error(
          'No bundled Markdown conversion for <' + node.name + '>'
        )
      }
      walk(node)
    }
  }
  walk(tree)

  // A construct inside a dedented wrapper is itself cut or replaced from the
  // start of its line, indentation included, so the dedent of that line is
  // already covered: applying both would shift the text and eat characters.
  const overlaps = (a, b) =>
    a.start === b.start || (a.start < b.end && b.start < a.end)
  const dedents = []
  for (const [at, width] of indents) {
    const indent = body.slice(at, at + width).match(/^ */)[0].length
    const edit = { start: at, end: at + indent, text: '' }
    if (indent && !edits.some((cut) => overlaps(edit, cut))) dedents.push(edit)
  }
  const applied = [...edits, ...dedents].sort(
    (a, b) => b.start - a.start || b.end - a.end
  )

  let out = body
  let from = Infinity
  for (const edit of applied) {
    // Two edits of the same text would corrupt the page: fail the build.
    if (edit.end > from) {
      throw new Error(
        `Overlapping edits at offset ${edit.start}: ${JSON.stringify(body.slice(edit.start, edit.end))}`
      )
    }
    from = edit.start
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  }
  return out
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
  const [{ unified }, { default: remarkParse }, { default: remarkMdx }] =
    await Promise.all([
      import('unified'),
      import('remark-parse'),
      import('remark-mdx'),
    ])
  const parser = unified().use(remarkParse).use(remarkMdx)
  const parse = (body) => parser.parse(body)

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
      parse,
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
