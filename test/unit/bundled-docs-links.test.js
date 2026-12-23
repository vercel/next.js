const { execFileSync } = require('child_process')
const { resolve } = require('path')

// The MDX parser is ESM-only. Exercise the packaging helper in plain Node.
const helper = resolve(__dirname, '../../packages/next/taskfile-doc-links.js')
function rewrite(source) {
  return execFileSync(
    process.execPath,
    [
      '-e',
      `
    const { createDocLinkRewriter } = require(process.argv[1])
    createDocLinkRewriter(['01-app/02-guides/index.mdx', '01-app/02-guides/forms.mdx', '02-pages/02-guides/forms.mdx', 'messages/example.mdx']).then(rewrite => {
      process.stdout.write(rewrite(require('fs').readFileSync(0,'utf8'), '01-app\\\\02-guides\\\\forms.mdx'))
    })
  `,
      helper,
    ],
    { input: source, encoding: 'utf8' }
  )
}

it('uses site paths for nested docs and keeps error message slugs intact', () => {
  const { bundledDocPath } = require('../../packages/next/taskfile-doc-links')
  expect(
    bundledDocPath('01-app\\03-api-reference\\02-components\\01-link.mdx')
  ).toBe('app/api-reference/components/link.md')
  expect(bundledDocPath('messages/404-page.mdx')).toBe('messages/404-page.md')
})

it('links to real files from the current page and preserves suffixes and titles', () => {
  const input = [
    '[See `/docs/pages/guides/forms`](</docs/pages/guides/forms?q=x#submit> "Guide")',
    '[Overview](/docs/app/guides/)',
    '[Error][msg]',
    '[msg]: /docs/messages/example#fix "Fix"',
    '<FixCard href="/docs/messages/example#fix" />',
    '[Not bundled](/docs/web-only)',
  ].join('\n\n')
  expect(rewrite(input)).toBe(
    [
      '[See `/docs/pages/guides/forms`](<../../pages/guides/forms.md?q=x#submit> "Guide")',
      '[Overview](index.md)',
      '[Error][msg]',
      '[msg]: ../../messages/example.md#fix "Fix"',
      '<FixCard href="../../messages/example.md#fix" />',
      '[Not bundled](https://nextjs.org/docs/web-only)',
    ].join('\n\n')
  )
})

it('keeps website-only links reachable from an installed page', () => {
  expect(
    rewrite('[Course](/learn/dashboard-app#setup) and [CDN](//cdn.example/a)')
  ).toBe(
    '[Course](https://nextjs.org/learn/dashboard-app#setup) and [CDN](//cdn.example/a)'
  )
})

it('leaves metadata, examples, media, website URLs and same-page anchors alone', () => {
  const source = [
    '---',
    'description: "[Example](/docs/app/guides/forms)"',
    '---',
    '',
    '`[Inline](/docs/app/guides/forms)`',
    '',
    '```md',
    '[Example](/docs/app/guides/forms)',
    '```',
    '',
    '![Image](/docs/light/diagram.png) [Here](#submit) [Web](https://nextjs.org/docs/app/guides/forms)',
  ].join('\n')
  expect(rewrite(source)).toBe(source)
})

it('indexes published pages from both routers and error pages by their installed paths', () => {
  const {
    docIndexEntry,
    renderDocIndex,
  } = require('../../packages/next/taskfile-doc-index')
  const page = (path, title) =>
    docIndexEntry(path, '---\ntitle: ' + title + '\n---\n')
  const entries = [
    page('messages/oops.mdx', 'An error'),
    docIndexEntry(
      '02-pages/guides/forms.mdx',
      '---\ntitle: Forms\ndescription: |\n  Handle submissions\n  on the server.\n---\n'
    ),
    docIndexEntry('01-app/draft.mdx', '---\nversion: draft\n---\n'),
    page('01-app\\02-guides\\forms.mdx', 'Forms'),
    page('01-app/01-getting-started/08-caching.mdx', 'Caching'),
    page(
      '01-app\\01-getting-started\\02-project-structure.mdx',
      'Project Structure'
    ),
    page('01-app/01-getting-started/01-installation.mdx', 'Installation'),
  ]
  const index = renderDocIndex(entries)
  expect(index).toBe(renderDocIndex(entries.reverse()))
  expect(index).toContain(
    [
      '## App Router',
      '',
      '- [Installation](app/getting-started/installation.md)',
      '- [Project Structure](app/getting-started/project-structure.md)',
      '- [Caching](app/getting-started/caching.md)',
      '- [Forms](app/guides/forms.md)',
    ].join('\n')
  )
  expect(index).toContain(
    '## Pages Router\n\n- [Forms](pages/guides/forms.md): Handle submissions on the server.'
  )
  expect(index).toContain(
    '## Errors and warnings\n\n- [An error](messages/oops.md)'
  )
  expect(index).not.toContain('draft.md')
  expect(index).not.toContain('(messages/oops.md):')
})
