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
      '[See `/docs/pages/guides/forms`](<../../02-pages/02-guides/forms.md?q=x#submit> "Guide")',
      '[Overview](index.md)',
      '[Error][msg]',
      '[msg]: ../../messages/example.md#fix "Fix"',
      '<FixCard href="../../messages/example.md#fix" />',
      '[Not bundled](https://nextjs.org/docs/web-only)',
    ].join('\n\n')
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
