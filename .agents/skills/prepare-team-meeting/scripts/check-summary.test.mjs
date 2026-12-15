// Offline tests for check-summary.mjs. Run with:
//   node --test .agents/skills/prepare-team-meeting/scripts/check-summary.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkSummary, parseArgs } from './check-summary.mjs'

const SCRIPT = fileURLToPath(new URL('./check-summary.mjs', import.meta.url))
const url = (n) => `https://github.com/vercel/next.js/pull/${n}`
const link = (n) => `[#${n}](${url(n)})`
const data = {
  window: { since: '2026-11-10', until: '2026-11-17' },
  prs: [
    { number: 1, author: 'a', status: 'merged', url: url(1), hasNumbers: true },
    { number: 2, author: 'a', status: 'draft', url: url(2), hasNumbers: true },
    { number: 3, author: 'b', status: 'open', url: url(3), hasNumbers: false },
    { number: 4, author: 'b', status: 'merged', url: url(4), hasNumbers: true },
  ],
  skipped: [
    {
      number: 8,
      author: 'a',
      status: 'open',
      url: url(8),
      reason: 'likely rebase-only (date heuristic)',
    },
  ],
}
const HEADER = [
  '# Team PRs: 2026-11-10–2026-11-17',
  '',
  'Legend: :merged: merged · :pull-request: open · :pr-draft: draft · 💥 breaking · ❓ decision needed · ☑️ decided · 📊 benchmark',
  '**Totals:** 2 :merged: · 1 :pull-request: · 1 :pr-draft:',
  '',
]
const doc = (...body) => [...HEADER, ...body, ''].join('\n')
// A category with one theme line and the given PR Details items.
const category = (name, owners, ...items) => [
  `- **${name}** (${owners})`,
  '  - Theme',
  '  - PR Details',
  ...items,
]

// A complete document with every kind of entry.
const good = doc(
  '- **Config** (@b)',
  '  - 💥 The deprecated `foo` option goes away; use `bar` instead',
  '  - New opt-in `baz` option, 10% faster builds on a large app',
  '  - ❓ Ship the removal in the next minor, or wait for the major?',
  '  - PR Details',
  `    - :merged: New \`baz\` option ${link(4)}`,
  '      - ☑️ Off by default, as agreed in review',
  `      - 📊 ${link(4)}: −10% build time (large app, cold; stacked on [#900](${url(900)}))`,
  `    - :pull-request: 💥 Removes the deprecated \`foo\` option; use \`bar\` instead ${link(3)}`,
  '      - ❓ Ship in the next minor, or wait for the major?',
  '- **Dev server** (@a)',
  '  - Faster startup',
  '  - PR Details',
  `    - :merged: Faster startup ${link(1)}`,
  `      - 📊 #1: warm start 261 → 213 ms`,
  `    - :pr-draft: Internal: cache cleanup ${link(2)}`
)

test('accepts a complete document and warns about missing 📊 lines', () => {
  const r = checkSummary(data, good)
  assert.deepEqual(r.errors, [])
  assert.equal(r.covered, 4)
  assert.deepEqual(r.warnings.length, 1)
  assert.match(r.warnings[0], /^#2:/)
})

test('reports missing PRs, wrong status, wrong owner, duplicates and bad links', () => {
  const text = checkSummary(
    data,
    doc(
      ...category(
        'Dev server',
        '@b',
        `    - :merged: Other [#9](${url(9)}), more [#4](https://example.com/4)`,
        `    - :merged: Again ${link(4)}, skipped ${link(8)}`,
        `    - :pull-request: Something ${link(1)}`
      )
    )
  ).errors.join('\n')
  assert.match(text, /#1 is merged, flagged :pull-request:/)
  assert.match(text, /#1 is by @a, listed under @b/)
  assert.match(text, /#9 is not in prs.json/)
  assert.match(text, /#8 was skipped as likely rebase-only \(date heuristic\)/)
  assert.match(text, /#4 links to https:\/\/example.com\/4/)
  assert.match(text, /#4 is listed twice/)
  assert.match(text, /#2 .* is missing/)
})

test('checks the title window and the totals', () => {
  const bad = good
    .replace('2026-11-10–2026-11-17', '2026-11-09–2026-11-16')
    .replace('**Totals:** 2 :merged:', '**Totals:** 3 :merged:')
  const text = checkSummary(data, bad).errors.join('\n')
  assert.match(text, /title must contain the window 2026-11-10–2026-11-17/)
  assert.match(text, /totals say 3\/1\/1, prs.json has 2\/1\/1/)
  const noTotals = good.replace(/^\*\*Totals:.*$/m, '')
  assert.match(
    checkSummary(data, noTotals).errors.join('\n'),
    /missing "\*\*Totals/
  )
})

test('rejects emoji statuses, headings, numbered lists, stray text and bad indentation', () => {
  const text = checkSummary(
    data,
    good +
      [
        '## 1. Dev server: @a',
        '1. Other category (@b)',
        'Some paragraph',
        '- **Dev server**',
        `    - :merged: x ${link(1)}`,
        `        - too deep`,
        '- **Other** (@a)',
        '  - Theme',
        '  - PR Details',
        '    - Not a PR item',
        `    - ✅ Old status emoji ${link(1)}`,
      ].join('\n')
  ).errors.join('\n')
  assert.match(text, /use a top-level .* not a heading/)
  assert.match(text, /not numbered lists/)
  assert.match(text, /text outside of a list item/)
  assert.match(text, /top-level items must be/)
  assert.match(text, /PR items go under a "PR Details" item/)
  assert.match(text, /indented by 0, 2, 4 or 6 spaces/)
  assert.match(
    text,
    /must start with :merged:, :pull-request: or :pr-draft:.*Not a PR/
  )
  assert.match(
    text,
    /must start with :merged:, :pull-request: or :pr-draft:.*✅/
  )
})

test('every category has 1–4 themes without PR numbers, then a last "PR Details" item', () => {
  const pr = (n, status = ':merged:') => `    - ${status} x ${link(n)}`
  const text = (...body) => checkSummary(data, doc(...body)).errors.join('\n')

  // No theme, and no PR Details.
  const missing = text(
    '- **A** (@a)',
    '  - PR Details',
    pr(1),
    pr(2, ':pr-draft:'),
    '- **B** (@b)',
    '  - Theme'
  )
  assert.match(missing, /"A" needs at least one theme line/)
  assert.match(missing, /"B" needs a "PR Details" item as its last item/)

  // Themes after PR Details, a second PR Details, PR numbers in themes.
  const misplaced = text(
    '- **A** (@a)',
    `  - Faster startup ${link(1)}`,
    '  - Smaller output (#2)',
    `  - See [this update](${url(1)})`,
    '  - PR Details',
    pr(1),
    '  - Late theme',
    '  - PR Details',
    pr(2, ':pr-draft:')
  )
  assert.match(misplaced, /"PR Details" must be the last item of "A"/)
  assert.match(misplaced, /"A" has a second "PR Details" item/)
  assert.equal(misplaced.match(/without PR numbers/g).length, 3)

  // An empty PR Details item.
  const empty = text(
    ...category('A', '@a', pr(1), pr(2, ':pr-draft:')),
    '- **B** (@b)',
    '  - Theme',
    '  - PR Details'
  )
  assert.match(empty, /"B" has no PR items under "PR Details"/)

  // PR items at the theme level, and too many themes.
  const flat = text(
    '- **A** (@a)',
    '  - One',
    '  - Two',
    '  - Three',
    '  - Four',
    '  - Five',
    `  - :merged: x ${link(1)}`,
    '  - PR Details',
    pr(2, ':pr-draft:')
  )
  assert.match(flat, /PR items go under "PR Details", indented by 4 spaces/)
  assert.match(flat, /"A" has 5 theme lines, at most 4/)
})

test('💥 and ❓ in PR details need a matching theme line, and the other way around', () => {
  const body = (themes, items) =>
    checkSummary(
      data,
      doc(
        '- **Config** (@b)',
        ...themes,
        '  - PR Details',
        ...items,
        ...category(
          'Dev',
          '@a',
          `    - :merged: x ${link(1)}`,
          `    - :pr-draft: y ${link(2)}`
        )
      )
    ).errors.join('\n')
  const items = [
    `    - :merged: 💥 Removes \`foo\` ${link(4)}`,
    `    - :pull-request: z ${link(3)}`,
    '      - ❓ Next minor or major?',
  ]
  const missing = body(['  - Config cleanup'], items)
  assert.match(
    missing,
    /a breaking change \(💥\) in its PR details but no 💥 theme/
  )
  assert.match(
    missing,
    /an open decision \(❓\) in its PR details but no ❓ theme/
  )

  const extra = body(
    ['  - 💥 Removes `foo`', '  - ❓ Next minor or major?'],
    [
      `    - :merged: Removes \`foo\` ${link(4)}`,
      `    - :pull-request: z ${link(3)}`,
    ]
  )
  assert.match(extra, /a 💥 theme line but no 💥 in its PR details/)
  assert.match(extra, /a ❓ theme line but no ❓ in its PR details/)

  assert.equal(
    body(['  - 💥 Removes `foo`; ❓ next minor or major?'], items),
    ''
  )
})

test('items in a category go merged, then open, then draft', () => {
  const text = checkSummary(
    data,
    doc(
      ...category(
        'Dev server',
        '@a',
        `    - :pr-draft: Internal ${link(2)}`,
        `    - :merged: Faster startup ${link(1)}`
      ),
      ...category(
        'Config',
        '@b',
        `    - :pull-request: x ${link(3)}`,
        `    - :merged: y ${link(4)}`
      )
    )
  ).errors
  assert.equal(
    text.filter((e) => /merged, then open, then draft/.test(e)).length,
    2
  )
  // The order restarts in every category.
  assert.deepEqual(checkSummary(data, good).errors, [])
})

test('each PR link follows its own description', () => {
  const shared = { ...data, prs: data.prs.map((p) => ({ ...p, author: 'a' })) }
  const body = (item) =>
    doc(
      ...category(
        'Dev',
        '@a',
        `    - :merged: ${item}`,
        `    - :pull-request: z ${link(3)}`,
        `    - :pr-draft: w ${link(2)}`
      )
    )
  const bad = [
    `Faster startup, smaller output ${link(1)} ${link(4)}`,
    `Faster startup, smaller output ${link(1)}, ${link(4)}`,
    `Faster startup ${link(1)} and ${link(4)}`,
    `${link(1)} Faster startup, ${link(4)} smaller output`,
  ]
  for (const item of bad) {
    assert.match(
      checkSummary(shared, body(item)).errors.join('\n'),
      /put each PR link right after the description/,
      item
    )
  }
  const ok = `Faster startup ${link(1)}, smaller output ${link(4)}`
  assert.deepEqual(checkSummary(shared, body(ok)).errors, [])
})

test('details must belong to a PR item and benchmarks to its PRs', () => {
  const r = checkSummary(
    data,
    doc(
      '      - 📊 #1: orphan before any item',
      '- **Dev server** (@a)',
      '  - Theme',
      '  - PR Details',
      '      - 📊 #1: orphan before any item in the category',
      `    - :merged: Faster startup ${link(1)}`,
      `      - 📊 #2: belongs to another item`,
      `      - 📊 [#1](https://example.com/1): wrong URL`,
      '      - 📊 no PR number',
      `    - :pr-draft: Internal ${link(2)}`,
      ...category(
        'Config',
        '@b',
        `    - :merged: y ${link(4)}`,
        `    - :pull-request: x ${link(3)}`
      )
    )
  )
  const text = r.errors.join('\n')
  assert.equal(text.match(/detail line without a PR item/g).length, 2)
  assert.match(text, /📊 #2 is not one of the PRs in the item above/)
  assert.match(text, /#1 links to https:\/\/example.com\/1/)
  assert.match(text, /📊 lines must start with the PR number/)
  // The misplaced benchmarks don't count, so #2 and #4 are still warned about.
  assert.deepEqual(
    r.warnings.map((w) => w.split(':')[0]),
    ['#2', '#4']
  )
})

test('allows two owners and enforces a valid line limit', () => {
  const shared = doc(
    ...category(
      'Shared',
      '@a, @b',
      `    - :merged: x ${link(1)}, y ${link(4)}`,
      `    - :pull-request: z ${link(3)}`,
      `    - :pr-draft: w ${link(2)}`
    )
  )
  assert.deepEqual(checkSummary(data, shared).errors, [])
  assert.match(
    checkSummary(data, shared, { maxLines: 5 }).errors.join('\n'),
    /11 lines, the limit is 5/
  )
  for (const maxLines of [NaN, 0, -1, 1.5, 201]) {
    assert.throws(() => checkSummary(data, shared, { maxLines }), /maxLines/)
  }
})

test('parseArgs validates the command line', () => {
  assert.deepEqual(parseArgs(['--prs', 'p.json', '--doc', 'd.md']), {
    prs: 'p.json',
    doc: 'd.md',
    maxLines: 200,
  })
  const bad = [
    [['--prs', 'p.json'], /Pass --prs and --doc/],
    [['--prs'], /needs a value/],
    [['--prs', '--doc', 'd.md'], /needs a value/],
    [['--prs', 'a', '--prs', 'b', '--doc', 'd'], /more than once/],
    [
      ['--prs', 'a', '--doc', 'd', '--max-lines', 'garbage'],
      /positive integer/,
    ],
    [['--bogus', 'x'], /Unknown argument/],
  ]
  for (const [argv, re] of bad) assert.throws(() => parseArgs(argv), re)
})

test('CLI: --help, exit codes and invalid limits', () => {
  const run = (...args) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  const help = run('--help')
  assert.equal(help.status, 0)
  assert.match(help.stdout, /^Usage: node check-summary.mjs/)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-summary-test-'))
  const prsPath = path.join(dir, 'prs.json')
  const docPath = path.join(dir, 'summary.md')
  fs.writeFileSync(prsPath, JSON.stringify(data))
  fs.writeFileSync(docPath, good)
  const ok = run('--prs', prsPath, '--doc', docPath)
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /4\/4 PRs covered, \d+ lines, 0 errors, 1 warnings/)

  fs.writeFileSync(docPath, good.replace(`${link(3)}`, ''))
  assert.equal(run('--prs', prsPath, '--doc', docPath).status, 1)
  const limit = run('--prs', prsPath, '--doc', docPath, '--max-lines', '500')
  assert.equal(limit.status, 2)
  assert.match(limit.stderr, /maxLines must be an integer from 1 to 200/)
  fs.rmSync(dir, { recursive: true })
})
