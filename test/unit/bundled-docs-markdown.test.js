const { join } = require('path')

const { execFileSync } = require('child_process')

const { docsPath, routerOf } = require('../../packages/next/taskfile-docs')

// The converter loads an ESM-only MDX parser that Jest cannot import, so it
// runs in plain Node through a small script.
function run(input, mediaHost = 'media.example.test') {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [join(__dirname, 'bundled-docs-markdown-convert.js')],
      {
        input: JSON.stringify(input),
        env: { ...process.env, NEXT_PUBLIC_VERCEL_IMAGE_BLOB_STORE: mediaHost },
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
      }
    )
  )
}
const toMarkdown = (source, options) => run({ source, ...options })

/** The lines of a Markdown file that are not inside a code block, with the fence lines. */
function prose(markdown) {
  const lines = []
  const fences = []
  let fence = null
  for (const line of markdown.split('\n')) {
    const match = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
    if (fence) {
      if (
        match &&
        match[1][0] === fence[0] &&
        match[1].length >= fence.length &&
        !match[2].trim()
      )
        fence = null
      continue
    }
    if (match) {
      fence = match[1]
      fences.push(line)
      continue
    }
    lines.push(line)
  }
  return { lines, fences }
}

describe('bundled docs as Markdown', () => {
  it("keeps only the file's own router", () => {
    const source = [
      '---',
      'title: Page',
      '---',
      '',
      'Shared.',
      '',
      '<AppOnly>',
      '',
      'App only.',
      '',
      '</AppOnly>',
      '',
      '<PagesOnly>',
      '',
      'Pages only.',
      '',
      '</PagesOnly>',
      '',
      'After.',
    ].join('\n')
    const app = toMarkdown(source, {
      relativePath: '01-app/02-guides/page.mdx',
    })
    expect(app).toContain('App only.')
    expect(app).not.toContain('Pages only.')
    expect(app).not.toContain('AppOnly')
    const pages = toMarkdown(source, {
      relativePath: '02-pages/02-guides/page.mdx',
    })
    expect(pages).toContain('Pages only.')
    expect(pages).not.toContain('App only.')
    // A page that belongs to neither router keeps both.
    const neither = toMarkdown(source, {
      relativePath: '04-community/page.mdx',
    })
    expect(neither).toContain('App only.')
    expect(neither).toContain('Pages only.')
    for (const output of [app, pages, neither]) {
      expect(output).toContain('title: Page')
      expect(output).toContain('Shared.')
      expect(output).toContain('After.')
    }
  })

  it.each([
    '<PagesOnly>\n\nPages only.\n\n</PagesOnly>',
    '{/* Editor note. */}',
  ])('removes a trailing child before a kept wrapper closes: %s', (child) => {
    const source = `Before.\n\n<AppOnly>\n\nKeep this.\n\n${child}\n\n</AppOnly>\n\nAfter.`
    const output = toMarkdown(source, { relativePath: '01-app/page.mdx' })
    expect(output.trim().split(/\n\s*\n/)).toEqual([
      'Before.',
      'Keep this.',
      'After.',
    ])
  })

  it('keeps guidance for coding agents, without its wrapper', () => {
    const source = [
      'Shown on the website.',
      '',
      '<AgentsOnly>',
      '',
      '> **For coding agents**: Read the [streaming guide](/docs/app/guides/streaming) first.',
      '',
      '<PagesOnly>',
      '',
      'Pages Router detail.',
      '',
      '</PagesOnly>',
      '',
      '</AgentsOnly>',
      '',
      'Also shown.',
    ].join('\n')

    const markdown = toMarkdown(source, {
      relativePath: '01-app/02-guides/example.mdx',
    })

    expect(markdown).toContain('> **For coding agents**: Read the')
    expect(markdown).toContain('Shown on the website.')
    expect(markdown).toContain('Also shown.')
    expect(markdown).not.toContain('AgentsOnly')
    expect(markdown).not.toContain('Pages Router detail.')
  })

  it('resolves router tags inside a sentence', () => {
    const source = [
      'Edit the <AppOnly>`app/page.tsx`</AppOnly><PagesOnly>`pages/index.tsx`</PagesOnly> file and save it.',
      '',
      'Forward the request to a <AppOnly>[Route Handler](/docs/app/route)</AppOnly> <PagesOnly>[API Route](/docs/pages/api)</PagesOnly>.',
      '',
      'Wrap content in an `<AppOnly>` or `<PagesOnly>` component.',
    ].join('\n')
    expect(toMarkdown(source, { relativePath: '01-app/page.mdx' })).toBe(
      [
        'Edit the `app/page.tsx` file and save it.',
        '',
        'Forward the request to a [Route Handler](/docs/app/route).',
        '',
        'Wrap content in an `<AppOnly>` or `<PagesOnly>` component.',
      ].join('\n')
    )
    expect(toMarkdown(source, { relativePath: '02-pages/page.mdx' })).toBe(
      [
        'Edit the `pages/index.tsx` file and save it.',
        '',
        'Forward the request to a [API Route](/docs/pages/api).',
        '',
        'Wrap content in an `<AppOnly>` or `<PagesOnly>` component.',
      ].join('\n')
    )
  })

  it('drops the separator when a router-only prefix disappears', () => {
    const source = '<AppOnly>Dynamic</AppOnly> pages render on the server.'
    expect(toMarkdown(source, { relativePath: '02-pages/guide.mdx' })).toBe(
      'pages render on the server.'
    )
    expect(toMarkdown(source, { relativePath: '01-app/guide.mdx' })).toBe(
      'Dynamic pages render on the server.'
    )
  })

  it('checks error fix cards against the headings in the installed Markdown', () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('fs')
    const { tmpdir } = require('os')
    const { spawnSync } = require('child_process')
    const dir = mkdtempSync(join(tmpdir(), 'bundled-docs-links-'))
    const page = join(dir, 'messages', 'example.md')
    const check = () =>
      spawnSync(
        process.execPath,
        [join(__dirname, 'bundled-docs-check-links.mjs'), dir],
        { encoding: 'utf8' }
      )
    try {
      mkdirSync(join(dir, 'messages'))
      writeFileSync(
        join(dir, 'llms.txt'),
        '[Fix](messages/example.md#use-cache-1)'
      )
      const source = [
        '<FixCard title="Read the fix" href="#missing-heading" />',
        '## Use `cache`',
        '## Use `cache`',
        '```md\n## Missing heading\n[Example](missing.md)\n```',
      ].join('\n\n')
      const render = (mdx) =>
        toMarkdown(mdx, { relativePath: 'messages/example.mdx' })
      writeFileSync(page, render(source))
      const broken = check()
      expect(broken.status).toBe(1)
      expect(broken.stderr.trim()).toBe(
        'messages/example.md:1: missing heading: #missing-heading'
      )
      writeFileSync(
        page,
        render(source.replace('#missing-heading', '#use-cache'))
      )
      const fixed = check()
      expect(fixed.stderr).toBe('')
      expect(fixed.status).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['> ', '> > '])(
    'preserves the quote depth of router-specific blocks with prefix %j',
    (quote) => {
      const source = [
        quote + 'Shared note.',
        quote + '<AppOnly>',
        quote + 'Use the App Router.',
        quote + '</AppOnly>',
        quote + '<PagesOnly>',
        quote + 'Use the Pages Router.',
        quote + '</PagesOnly>',
        '',
        'Outside the quote.',
      ].join('\n')

      for (const [path, label] of [
        ['01-app', 'App'],
        ['02-pages', 'Pages'],
      ]) {
        expect(toMarkdown(source, { relativePath: path + '/guide.mdx' })).toBe(
          [
            quote + 'Shared note.',
            quote.trimEnd(),
            quote + `Use the ${label} Router.`,
            '',
            'Outside the quote.',
          ].join('\n')
        )
      }
    }
  )

  it('handles the shapes that defeat pattern matching', () => {
    const source = [
      '<PagesOnly>',
      '',
      'Outer.',
      '',
      '<PagesOnly>',
      '',
      'Nested.',
      '',
      '</PagesOnly>',
      '',
      'Still outer.',
      '',
      '</PagesOnly >',
      '',
      '- Item one',
      '',
      '  <AppOnly>',
      '',
      '  Inside a list item.',
      '',
      '  </AppOnly>',
      '',
      '- Item two',
    ].join('\n')
    const app = toMarkdown(source, { relativePath: '01-app/page.mdx' })
    expect(app).not.toMatch(/Outer|Nested|PagesOnly|AppOnly/)
    expect(app).toContain('- Item one')
    expect(app).toContain('  Inside a list item.')
    expect(app).toContain('- Item two')
    const pages = toMarkdown(source, { relativePath: '02-pages/page.mdx' })
    expect(pages).toContain('Outer.')
    expect(pages).toContain('Nested.')
    expect(pages).toContain('Still outer.')
    expect(pages).not.toMatch(/Inside a list item|PagesOnly|AppOnly/)
  })

  it('fills a page that shares content from the page it names', () => {
    const pointer = [
      '---',
      'title: CSS',
      'source: app/getting-started/css',
      '---',
      '',
      '{/* DO NOT EDIT. */}',
      '',
    ].join('\n')
    const shared = [
      '---',
      'title: App CSS',
      '---',
      '',
      '<PagesOnly>',
      '',
      'For Pages.',
      '',
      '</PagesOnly>',
      '',
      'Body.',
    ].join('\n')
    const output = toMarkdown(pointer, {
      relativePath: '02-pages/01-getting-started/06-css.mdx',
      shared: { 'app/getting-started/css': shared },
    })
    expect(output).toContain('title: CSS')
    expect(output).not.toContain('title: App CSS')
    expect(output).toContain('For Pages.')
    expect(output).toContain('Body.')
    expect(output).not.toContain('DO NOT EDIT')
  })

  it('keeps the TypeScript sample of a pair and leaves other code alone', () => {
    const source = [
      '```tsx filename="app/page.tsx" switcher',
      'export default function Page() {}',
      '```',
      '',
      '```jsx filename="app/page.js" switcher',
      'export default function Page() {}',
      '```',
      '',
      '```jsx filename="app/only.js"',
      '<AppOnly>',
      "<div style={{ color: 'red' }} />",
      '```',
    ].join('\n')
    const output = toMarkdown(source, { relativePath: '01-app/page.mdx' })
    expect(output).toContain('```tsx filename="app/page.tsx"\n')
    expect(output).not.toContain('switcher')
    expect(output).not.toContain('app/page.js')
    // Inside a code block, nothing is treated as markup.
    expect(output).toContain(
      '```jsx filename="app/only.js"\n<AppOnly>\n<div style={{ color: \'red\' }} />\n```'
    )
  })

  it('drops each JavaScript twin when two TypeScript samples come before their twins', () => {
    const sample = (lang, file, body) =>
      [`\`\`\`${lang} filename="${file}" switcher`, body, '```'].join('\n')
    const source = [
      sample('tsx', 'app/page.tsx', 'const page = 1'),
      sample('tsx', 'app/search.tsx', 'const search = 1'),
      sample('jsx', 'app/page.js', 'const pageJs = 1'),
      sample('jsx', 'app/search.js', 'const searchJs = 1'),
      // A JavaScript sample with no TypeScript one above it stays.
      sample('jsx', 'app/alone.js', 'const alone = 1'),
    ].join('\n\n')
    const output = toMarkdown(source, { relativePath: '01-app/page.mdx' })
    expect(output).toContain('const page = 1')
    expect(output).toContain('const search = 1')
    expect(output).not.toContain('pageJs')
    expect(output).not.toContain('searchJs')
    expect(output).toContain('```jsx filename="app/alone.js"\nconst alone = 1')
    expect(output).not.toContain('switcher')
  })

  it('leaves blank lines inside a code block as written', () => {
    const source = [
      'Before.',
      '',
      '```txt',
      'one',
      '',
      '',
      '',
      'two',
      '```',
    ].join('\n')
    expect(toMarkdown(source, { relativePath: '01-app/page.mdx' })).toBe(source)
  })

  it('removes a note to docs authors after text on the same line, and an empty anchor', () => {
    const source = [
      '- Prerendering is the default. {/* TODO: update later */}',
      '',
      '<span id="old-anchor" />',
      '',
      '## Heading',
      '',
      'A <span>kept</span> word.',
    ].join('\n')
    const output = toMarkdown(source, { relativePath: '01-app/page.mdx' })
    expect(output).toBe(
      [
        '- Prerendering is the default.',
        '',
        '## Heading',
        '',
        'A <span>kept</span> word.',
      ].join('\n')
    )
  })

  it('lists the pages under a section page that has no body', () => {
    const page = (title, description) =>
      [
        '---',
        `title: ${title}`,
        ...(description ? [`description: ${description}`] : []),
        '---',
        '',
        'Body.',
      ].join('\n')
    const files = {
      '01-app/02-guides/index.mdx': page('Guides'),
      '01-app/02-guides/10-forms.mdx': page('Forms', '"Build forms."'),
      '01-app/02-guides/2-caching.mdx': page('Caching', 'Cache data.'),
      '01-app/02-guides/testing/index.mdx': page('Testing'),
      '01-app/02-guides/draft.mdx': '---\ntitle: Draft\nversion: draft\n---\n',
      '01-app/02-guides/testing/playwright.mdx': page('Playwright'),
      '01-app/03-api-reference/index.mdx': page('API Reference'),
    }
    const index = '---\ntitle: Guides\n---\n'
    expect(
      toMarkdown(index, { relativePath: '01-app/02-guides/index.mdx', files })
    ).toBe(
      [
        '---',
        'title: Guides',
        '---',
        '',
        '- [Caching](/docs/app/guides/caching): Cache data.',
        '- [Forms](/docs/app/guides/forms): Build forms.',
        '- [Testing](/docs/app/guides/testing)',
        '',
      ].join('\n')
    )
    // An introduction does not replace the child list.
    expect(
      toMarkdown(index + '\nIntro.\n', {
        relativePath: '01-app/02-guides/index.mdx',
        files,
      })
    ).toContain('Intro.\n\n- [Caching](/docs/app/guides/caching)')
  })

  it('uses explicit related links instead of automatic children, in the order the author chose', () => {
    const source = [
      '---',
      'title: Guides',
      'related:',
      '  title: Read next',
      '  links: [app/forms, app/cache]',
      '---',
      '',
      'Introduction.',
    ].join('\n')
    const output = toMarkdown(source, {
      relativePath: '01-app/02-guides/index.mdx',
      shared: {
        'app/forms': '---\ntitle: Building forms\nnav_title: Forms\n---\n',
        'app/cache': '---\ntitle: Caching\n---\n',
      },
      files: { '01-app/02-guides/other.mdx': '---\ntitle: Other\n---\n' },
    })
    expect(output.split('Introduction.')[1].trim()).toBe(
      '## Read next\n\n- [Forms](/docs/app/forms)\n- [Caching](/docs/app/cache)'
    )
  })

  it('converts what sits inside a styled wrapper without eating text', () => {
    const source = [
      "<div style={{ padding: '1rem' }}>",
      '  Some text here.',
      '',
      '  <Image',
      '    alt="Diagram"',
      '    srcLight="/docs/light/diagram.png"',
      '  />',
      '',
      '  <PagesOnly>',
      '',
      '  Only for the Pages Router.',
      '',
      '  </PagesOnly>',
      '',
      '  <AppOnly>',
      '',
      '  Only for the App Router.',
      '',
      '  </AppOnly>',
      '',
      '  Last line with a <Check size={18} /> in it.',
      "  <span style={{ fontSize: '0.875rem', opacity: 0.7 }}>",
      '    A caption.',
      '  </span>',
      '</div>',
    ].join('\n')
    const output = toMarkdown(source, { relativePath: '01-app/page.mdx' })
    expect(output).toContain('Some text here.')
    expect(output).toMatch(
      /!\[Diagram\]\(https:\/\/[^)]*\/docs\/light\/diagram\.png\)/
    )
    expect(output).toContain('Only for the App Router.')
    expect(output).not.toContain('Pages Router')
    expect(output).toContain('Last line with a ✓ in it.')
    expect(output).not.toMatch(/<\/?(div|span|AppOnly|PagesOnly|Image)\b/)
    // Nothing indented is left, and no line lost its first characters.
    for (const line of output.split('\n')) expect(line).not.toMatch(/^\s+\S/)
    expect(output.split('\n').filter(Boolean)).toEqual([
      'Some text here.',
      expect.stringMatching(/^!\[Diagram\]/),
      'Only for the App Router.',
      'Last line with a ✓ in it.',
      'A caption.',
    ])
  })

  it('leaves code inside a styled wrapper with its own indentation', () => {
    const fence = '```'
    // Content not indented under the wrapper: nothing to take off.
    const flat = [
      "<div style={{ padding: '1rem' }}>",
      '',
      'Run this:',
      '',
      `${fence}py`,
      'def f():',
      '  return 1',
      fence,
      '',
      '</div>',
    ].join('\n')
    expect(toMarkdown(flat, { relativePath: '01-app/page.mdx' }).trim()).toBe(
      ['Run this:', '', `${fence}py`, 'def f():', '  return 1', fence].join(
        '\n'
      )
    )
    // Content indented under the wrapper, code included: all of it moves out.
    const indented = [
      "<div style={{ padding: '1rem' }}>",
      '  Run this:',
      '',
      `  ${fence}py`,
      '  def f():',
      '    return 1',
      `  ${fence}`,
      '</div>',
    ].join('\n')
    expect(
      toMarkdown(indented, { relativePath: '01-app/page.mdx' }).trim()
    ).toBe(
      ['Run this:', '', `${fence}py`, 'def f():', '  return 1', fence].join(
        '\n'
      )
    )
    // Text indented, code not: the code keeps its leading spaces.
    const mixed = [
      "<div style={{ padding: '1rem' }}>",
      '  Run this:',
      '',
      `${fence}yaml`,
      '  key: value',
      fence,
      '</div>',
    ].join('\n')
    expect(toMarkdown(mixed, { relativePath: '01-app/page.mdx' }).trim()).toBe(
      ['Run this:', '', `${fence}yaml`, '  key: value', fence].join('\n')
    )
  })

  it('turns website layout into Markdown', () => {
    const source = [
      '<div',
      '  style={{',
      "    padding: '1rem',",
      '  }}',
      '>',
      '  Start with the guide.',
      '</div>',
      '',
      '<FixCardGrid>',
      '  <FixCard',
      '    group="cache"',
      '    title="Cache the timestamp"',
      '    href="#cache-the-timestamp"',
      '    snippets={[',
      '      { text: \'  "use cache"\', highlight: true },',
      "      { text: 'return <time>{Date.now()}</time>' },",
      '    ]}',
      '  />',
      '</FixCardGrid>',
      '',
      '<Video',
      '  caption="Analyzer walkthrough"',
      '  src="/videos/analyzer.mp4"',
      '  width={1708}',
      '/>',
      '',
      '<Image',
      '  alt="App Folder Structure"',
      '  caption="Folders in the app directory."',
      '  srcLight="/docs/light/app.png"',
      '  srcDark="/docs/dark/app.png"',
      '  width="1600"',
      '/>',
    ].join('\n')
    const output = toMarkdown(source, {
      relativePath: 'blocking-prerender-current-time.mdx',
    })
    expect(output).toBe(
      [
        'Start with the guide.',
        '',
        'Cache: [Cache the timestamp](#cache-the-timestamp)',
        '',
        '```',
        '  "use cache"',
        'return <time>{Date.now()}</time>',
        '```',
        '',
        '[Analyzer walkthrough](https://media.example.test/videos/analyzer.mp4)',
        '',
        '![App Folder Structure](https://media.example.test/docs/light/app.png)',
        '',
        'Folders in the app directory.',
      ].join('\n')
    )
  })

  it('keeps image captions visible with or without a media host', () => {
    const caption = 'Next.js Bundle Analyzer import chain view'
    const alt =
      'The posts page imports ChevronLeftIcon.js through transitions.tsx.'
    const input = {
      relativePath: '01-app/package-bundling.mdx',
      source: `<Image alt="${alt}" caption="${caption}" srcLight="/docs/light/bundle-analyzer.png" />`,
    }
    expect(run(input)).toBe(
      `![${alt}](https://media.example.test/docs/light/bundle-analyzer.png)\n\n${caption}`
    )
    expect(run(input, '')).toBe(`_${alt}_\n\n${caption}`)
  })

  it('requires alt on docs images even when they have a source and caption', () => {
    const page = { relativePath: '01-app/media.mdx' }
    expect(() =>
      toMarkdown(
        '<Image src="/docs/analyzer.png" caption="Import chain" />',
        page
      )
    ).toThrow(/<Image> requires a string alt attribute/)
  })

  it('rejects an image with no source or description and a video with no source', () => {
    const page = { relativePath: '01-app/media.mdx' }
    expect(() => toMarkdown('<Image alt="" />', page)).toThrow(
      /<Image> without/
    )
    expect(() => toMarkdown('<Video caption="Walkthrough" />', page)).toThrow(
      /<Video> without a src/
    )
  })

  it('links an uncaptioned video and retains its source without a store', () => {
    const relativePath = '01-app/media.mdx'
    const video = {
      source: '<Video src="/videos/analyzer.mp4" />',
      relativePath,
    }
    expect(run(video)).toBe(
      '[Video](https://media.example.test/videos/analyzer.mp4)'
    )
    expect(run(video, '')).toBe('/videos/analyzer.mp4')
  })

  it('accepts an explicitly decorative image without a caption', () => {
    const input = {
      source: '<Image alt="" src="/docs/decoration.png" />',
      relativePath: '01-app/media.mdx',
    }
    expect(run(input)).toBe(
      '![](https://media.example.test/docs/decoration.png)'
    )
    expect(run(input, '')).toBe('')
  })

  it('keeps media descriptions and external URLs without a configured store', () => {
    const source = [
      '<Image alt="Folder diagram" srcLight="/docs/light/app.png" />',
      '<Video caption="Walkthrough" src="/videos/analyzer.mp4" />',
      '<Image alt="External" src="https://assets.example.test/photo.png" />',
      '<Video caption="External video" src="https://assets.example.test/clip.mp4" />',
    ].join('\n\n')

    expect(run({ source, relativePath: '01-app/media.mdx' }, '')).toBe(
      [
        '_Folder diagram_',
        'Walkthrough',
        '![External](https://assets.example.test/photo.png)',
        '[External video](https://assets.example.test/clip.mp4)',
      ].join('\n\n')
    )
  })

  it('reads each snippet line from its own text, not its highlighted parts', () => {
    const source = [
      '<FixCardGrid>',
      '  <FixCard',
      '    group="render"',
      '    title="Render the dropped segment"',
      '    href="#render-the-dropped-segment"',
      '    snippets={[',
      '      {',
      "        text: 'function Layout({ children }) {',",
      '        parts: [',
      "          { text: 'function Layout({ ' },",
      "          { text: 'children', highlight: true },",
      "          { text: ' }) {' },",
      '        ],',
      '      },',
      "      { text: '}' },",
      '    ]}',
      '  />',
      '</FixCardGrid>',
    ].join('\n')
    expect(
      toMarkdown(source, { relativePath: 'instant-unrendered-segment.mdx' })
    ).toBe(
      [
        'Render: [Render the dropped segment](#render-the-dropped-segment)',
        '',
        '```',
        'function Layout({ children }) {',
        '}',
        '```',
      ].join('\n')
    )
  })

  it('reads snippet text in any quote style, with its escapes', () => {
    const source = [
      '<FixCard',
      '  title="Quote it"',
      '  snippets={[',
      `    { text: "it's \\"quoted\\"" },`,
      '    { text: `  <DataChild />` },',
      "    { text: 'a\\\\b' },",
      '  ]}',
      '/>',
    ].join('\n')
    expect(toMarkdown(source, { relativePath: 'x.mdx' })).toBe(
      [
        'Quote it',
        '',
        '```',
        `it's "quoted"`,
        '  <DataChild />',
        'a\\b',
        '```',
      ].join('\n')
    )
  })

  it('fails on a snippet whose text is not a string literal', () => {
    const source = [
      '<FixCard',
      '  title="Computed"',
      // eslint-disable-next-line no-template-curly-in-string -- MDX source, not a template
      '  snippets={[{ text: `${code}` }]}',
      '/>',
    ].join('\n')
    expect(() => toMarkdown(source, { relativePath: 'x.mdx' })).toThrow()
  })

  it('turns the tick and cross icons into characters, in table cells too', () => {
    const source = [
      '| Option | App | Pages |',
      '| --- | --- | --- |',
      '| `a` | <Check size={18} /> | <Cross size={18} /> |',
      '',
      'Name them as `<Check />` in prose.',
    ].join('\n')
    expect(toMarkdown(source, { relativePath: '01-app/page.mdx' })).toBe(
      [
        '| Option | App | Pages |',
        '| ------ | --- | ----- |',
        '| `a`    | ✓   | ✗     |',
        '',
        'Name them as `<Check />` in prose.',
      ].join('\n')
    )
  })

  it('keeps fenced examples inside native HTML readable as Markdown', () => {
    const source =
      '<AppOnly>\n\n<table>\n<tr>\n<td>\n\n```js switcher\nlet x = 1\n```\n\n</td>\n</tr>\n</table>\n\n</AppOnly>'
    const output = toMarkdown(source, { relativePath: '01-app/page.mdx' })
    expect(output).toContain('<td>\n\n```js\nlet x = 1\n```\n\n</td>')
  })

  it('fails on unknown components even inside another kept wrapper', () => {
    expect(() =>
      toMarkdown(
        '<AppOnly>\n\n<FixCardGrid>\n<Mystery />\n</FixCardGrid>\n\n</AppOnly>',
        { relativePath: '01-app/page.mdx' }
      )
    ).toThrow(/No bundled Markdown conversion for <Mystery>/)
  })

  it('names a docs file the way pages refer to it', () => {
    expect(docsPath('01-app/02-guides/forms.mdx')).toBe('app/guides/forms')
  })

  // Every page the package ships, converted the way the build converts it.
  describe('every docs and error page', () => {
    let pages
    beforeAll(() => {
      pages = run({ corpus: true })
    })

    it('preserves the navigation destinations from the same source tree', () => {
      const { load, JSON_SCHEMA } = require('js-yaml')
      const { posix } = require('path')
      const docs = pages.filter((page) => page.name.startsWith('docs/'))
      const missing = []
      const frontmatter = (source) => {
        const [, yaml] = source.match(/^---\r?\n([\s\S]*?)\r?\n---/) ?? []
        return load(yaml ?? '', { schema: JSON_SCHEMA }) ?? {}
      }
      const published = docs.filter(
        (page) =>
          String(frontmatter(page.source).version).trim().toLowerCase() !==
          'draft'
      )
      const pathsBySlug = new Map(
        docs.map(({ file }) => [
          docsPath(file).replace(/\/index$/, ''),
          docsPath(file) + '.md',
        ])
      )
      for (const { name, file, source, output } of docs) {
        const { related } = frontmatter(source)
        const path = file.replaceAll('\\', '/')
        const dir = posix.dirname(path)
        const expected = related
          ? (related.links ?? [])
          : posix.basename(path) === 'index.mdx'
            ? published
                .filter((page) => {
                  const child = page.file.replaceAll('\\', '/')
                  return (
                    child !== path &&
                    posix.dirname(child.replace(/\/index\.mdx$/, '.mdx')) ===
                      dir
                  )
                })
                .map((page) => docsPath(page.file).replace(/\/index$/, ''))
            : []
        // Only count rendered navigation items, not frontmatter or example code.
        const body = output.replace(/^---[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
        const destinations = new Set(
          prose(body).lines.flatMap((line) => {
            const link = line.match(/^- \[.*\]\(([^)]+\.md)\)/)
            return link
              ? [
                  posix.normalize(
                    posix.join(posix.dirname(docsPath(file)), link[1])
                  ),
                ]
              : []
          })
        )
        for (const slug of expected) {
          const target = pathsBySlug.get(slug)
          if (!target || !destinations.has(target))
            missing.push(name + ': /docs/' + slug)
        }
      }
      expect(missing).toEqual([])
    })

    it('has no website markup left outside code', () => {
      const left = []
      for (const page of pages) {
        const { lines, fences } = prose(page.output)
        for (const line of lines) {
          // Anywhere in a line, except where a page names a tag in inline code.
          const text = line.replace(/`+[^`]*`+/g, '')
          if (
            /\{\/\*/.test(text) ||
            // Inline CSS, or what is left of it when a cut goes wrong.
            /style=\{\{|^\s*\}\}\s*>?\s*$/.test(text) ||
            /<span id="[^"]*"\s*\/>/.test(text) ||
            /<\/?(AppOnly|PagesOnly|FixCardGrid|FixCard|Image|Video|Check|Cross)\b/.test(
              text
            )
          ) {
            left.push(`${page.name}: ${line.trim()}`)
          }
        }
        for (const line of fences)
          if (/\sswitcher(\s|$)/.test(line))
            left.push(`${page.name}: ${line.trim()}`)
      }
      expect(left).toEqual([])
    })

    it('has no TypeScript sample directly followed by its JavaScript twin', () => {
      // The converter keeps only the TypeScript sample of a `switcher` pair.
      // A pair that is not marked `switcher` in the source ships both.
      const twins = []
      for (const page of pages) {
        let previous = null
        let fence = null
        for (const line of page.output.split('\n')) {
          const match = line.match(/^\s*(`{3,}|~{3,})\s*(\S*)/)
          if (fence) {
            if (
              match &&
              match[1][0] === fence[0] &&
              match[1].length >= fence.length &&
              !match[2]
            ) {
              fence = null
            }
            continue
          }
          if (match) {
            fence = match[1]
            if (/^jsx?$/.test(match[2]) && previous)
              twins.push(`${page.name}: ${previous.trim()} / ${line.trim()}`)
            previous = /^tsx?$/.test(match[2]) ? line : null
          } else if (line.trim()) previous = null
        }
      }
      expect(twins).toEqual([])
    })

    it('keeps every sentence of a page with no router-specific content', () => {
      // A cut at the wrong offset eats the text after it. Every plain
      // sentence the source has on a line of its own must still be there.
      const lost = []
      for (const page of pages) {
        if (
          /<\/?(AppOnly|PagesOnly)\b/.test(page.source) ||
          /^source:/m.test(page.source)
        )
          continue
        const kept = new Set(
          prose(page.output).lines.map((line) => line.trim())
        )
        for (const line of prose(page.source).lines) {
          const text = line.trim()
          if (
            /^[A-Z].*[.:]$/.test(text) &&
            !/[<>{}]/.test(text.replace(/`+[^`]*`+/g, '')) &&
            !kept.has(text)
          )
            lost.push(`${page.name}: ${text}`)
        }
      }
      expect(lost).toEqual([])
    })

    it('leaves no page without a body', () => {
      const empty = pages
        .filter(
          (page) =>
            page.output.replace(/^---\n[\s\S]*?\n---\n?/, '').trim() === ''
        )
        .map((page) => page.name)
      expect(empty).toEqual([])
    })

    it('keeps no JavaScript sample that repeats a TypeScript one', () => {
      // A paired JavaScript sample survives only where the page has no
      // TypeScript one to pair it with.
      const kept = []
      const isJs = (fence) => /^\s*`+jsx?\b/.test(fence)
      const isTs = (fence) => /^\s*`+tsx?\b/.test(fence)
      const paired = (fence) => /\sswitcher(\s|$)/.test(fence)
      for (const page of pages) {
        if (page.source.includes('\nsource:')) continue
        const source = prose(page.source).fences.filter(paired)
        const unmatched = Math.max(
          0,
          source.filter(isJs).length - source.filter(isTs).length
        )
        const before = prose(page.source).fences.filter(isJs).length
        const after = prose(page.output).fences.filter(isJs).length
        const dropped = before - after
        if (dropped < source.filter(isJs).length - unmatched)
          kept.push(
            `${page.name}: ${source.filter(isJs).length - dropped} left`
          )
      }
      expect(kept).toEqual([])
    })

    it('keeps every heading that is not for the other router', () => {
      const missing = []
      for (const page of pages) {
        // A page that shares content takes its headings from the page it names.
        if (
          /^source:/m.test(
            page.source.match(/^---\n[\s\S]*?\n---\n/)?.[0] ?? ''
          )
        )
          continue
        const kept = new Set(
          prose(page.output).lines.filter((line) => /^#{1,6} /.test(line))
        )
        let other = 0
        for (const line of prose(page.source).lines) {
          const open = line.match(/^\s*<(AppOnly|PagesOnly)>\s*$/)
          if (open) {
            const router = routerOf(page.file)
            const mine =
              router === 'app'
                ? 'AppOnly'
                : router === 'pages'
                  ? 'PagesOnly'
                  : null
            if (other > 0 || (mine && open[1] !== mine)) other++
            continue
          }
          if (/^\s*<\/(AppOnly|PagesOnly)>\s*$/.test(line)) {
            if (other > 0) other--
            continue
          }
          if (other === 0 && /^#{1,6} /.test(line) && !kept.has(line))
            missing.push(`${page.name}: ${line}`)
        }
      }
      expect(missing).toEqual([])
    })

    it('resolves every page that shares content', () => {
      const unresolved = pages
        // The page it names exists, and its content replaced the note to docs authors.
        .filter(
          (page) =>
            page.sharedFound === false ||
            (page.sharedFound && page.output.includes('DO NOT EDIT'))
        )
        .map((page) => page.name)
      expect(pages.filter((page) => page.sharedFound).length).toBeGreaterThan(
        100
      )
      expect(unresolved).toEqual([])
    })
  })
})
