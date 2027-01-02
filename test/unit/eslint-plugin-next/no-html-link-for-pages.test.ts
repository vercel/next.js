/* eslint-env jest */
import { Linter } from 'eslint'
import { rules } from '@next/eslint-plugin-next'
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'

const NextESLintRule = rules['no-html-link-for-pages']

const withCustomPagesDir = path.join(__dirname, 'with-custom-pages-dir')
const withNestedPagesDir = path.join(__dirname, 'with-nested-pages-dir')
const withoutPagesDir = path.join(__dirname, 'without-pages-dir')
const withAppDir = path.join(__dirname, 'with-app-dir')

const linters = {
  withoutPages: new Linter({
    cwd: withoutPagesDir,
    configType: 'eslintrc',
  }),
  withApp: new Linter({
    cwd: withAppDir,
    configType: 'eslintrc',
  }),
  withNestedPages: new Linter({
    cwd: withNestedPagesDir,
    configType: 'eslintrc',
  }),
  withCustomPages: new Linter({
    cwd: withCustomPagesDir,
    configType: 'eslintrc',
  }),
}

const linterConfig: any = {
  rules: {
    'no-html-link-for-pages': [2],
  },
  parserOptions: {
    ecmaVersion: 2018,
    sourceType: 'module',
    ecmaFeatures: {
      modules: true,
      jsx: true,
    },
  },
}
const linterConfigWithCustomDirectory: any = {
  ...linterConfig,
  rules: {
    'no-html-link-for-pages': [
      2,
      path.join(withCustomPagesDir, 'custom-pages'),
    ],
  },
}
const linterConfigWithMultipleDirectories = {
  ...linterConfig,
  rules: {
    'no-html-link-for-pages': [
      2,
      [
        path.join(withCustomPagesDir, 'custom-pages'),
        path.join(withCustomPagesDir, 'custom-pages/list'),
      ],
    ],
  },
}
const linterConfigWithNestedContentRootDirDirectory = {
  ...linterConfig,
  settings: {
    next: {
      rootDir: path.join(withNestedPagesDir, 'demos/with-nextjs'),
    },
  },
}

for (const linter of Object.values(linters)) {
  linter.defineRules({
    'no-html-link-for-pages': NextESLintRule,
  })
}

const validCode = `
import Link from 'next/link';

export class Blah extends Head {
  render() {
    return (
      <div>
        <Link href='/'>
          <a>Homepage</a>
        </Link>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`

const validAnchorCode = `
import Link from 'next/link';

export class Blah extends Head {
  render() {
    return (
      <div>
        <a href='#heading'>Homepage</a>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`

const validExternalLinkCode = `
import Link from 'next/link';

export class Blah extends Head {
  render() {
    return (
      <div>
        <a href='https://google.com/'>Homepage</a>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`

const validDownloadLinkCode = `
import Link from 'next/link';

export class Blah extends Head {
  render() {
    return (
      <div>
        <a href='/static-file.csv' download>Download</a>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`
const validTargetBlankLinkCode = `
import Link from 'next/link';

export class Blah extends Head {
  render() {
    return (
      <div>
        <a target="_blank" href='/new-tab'>New Tab</a>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`

const validPublicFile = `
import Link from 'next/link';

export class Blah extends Head {
  render() {
    return (
      <div>
        <a href='/presentation.pdf'>View PDF</a>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`

const invalidStaticCode = `
import Link from 'next/link';

export class Blah extends Head {
  render() {
    return (
      <div>
        <a href='/'>Homepage</a>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`

const invalidDynamicCode = `
import Link from 'next/link';

export class Blah extends Head {
  render() {
    return (
      <div>
        <a href='/list/foo/bar'>Homepage</a>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`
const secondNonMatchingDynamicCode = `
import Link from 'next/link';

export class Blah extends Head {
  render() {
    return (
      <div>
        <a href='/list/foo/'>Homepage</a>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`

const thirdNonMatchingDynamicCode = `
import Link from 'next/link';

export class Blah extends Head {
  render() {
    return (
      <div>
        <a href='/list/lorem-ipsum/'>Homepage</a>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`
const validInterceptedRouteCode = `
import Link from 'next/link';
export class Blah extends Head {
  render() {
    return (
      <div>
        <Link href='/photo/1/'>Photo</Link>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`

const invalidInterceptedRouteCode = `
import Link from 'next/link';
export class Blah extends Head {
  render() {
    return (
      <div>
        <a href='/photo/1/'>Photo</a>
        <h1>Hello title</h1>
      </div>
    );
  }
}
`
describe('no-html-link-for-pages', function () {
  describe.each([
    ['pages', linters.withCustomPages, linterConfigWithCustomDirectory],
    ['app', linters.withApp, linterConfig],
  ])('indirect hrefs with %s directory', (_name, linter, config) => {
    it('reports the inline, constant, and mapped anchors together', () => {
      const code = [
        'const localHref = "/"',
        'const navigation = [{ href: "/", label: "Home" }]',
        'export default function Page() {',
        '  return <>',
        '    <a href="/">Inline</a>',
        '    <a href={localHref}>Constant</a>',
        '    {navigation.map(item => <a key={item.href} href={item.href}>{item.label}</a>)}',
        '  </>',
        '}',
      ].join('\n')
      const reports = linter.verify(code, config, { filename: 'foo.js' })
      expect(reports.map(({ line }) => line)).toEqual([5, 6, 7])
      expect(
        reports.every(({ ruleId }) => ruleId === 'no-html-link-for-pages')
      ).toBe(true)
    })

    it.each([
      ['expression literal', 'export default () => <a href={"/"}>Home</a>'],
      ['template literal', 'export default () => <a href={`/`}>Home</a>'],
      [
        'local constant',
        'const href = "/"; export default () => <a href={href}>Home</a>',
      ],
      [
        'constant object',
        'const item = { href: "/" }; export default () => <a href={item.href}>Home</a>',
      ],
      [
        'mapped object',
        'const navigation = [{ href: "/" }]; export default () => navigation.map(item => <a href={item.href}>Home</a>)',
      ],
      [
        'shadowed map receiver name',
        'const item = [{ href: "/" }]; export default () => item.map(item => <a href={item.href}>Home</a>)',
      ],
      [
        'computed mapped property',
        'const navigation = [{ href: "/" }]; export default () => navigation.map(item => <a href={item["href"]}>Home</a>)',
      ],
      [
        'mapped string',
        'const navigation = ["/"]; export default () => navigation.map(href => <a href={href}>Home</a>)',
      ],
      [
        'mixed destinations',
        'const navigation = [{ href: "https://example.com" }, { href: "/" }, { href: "/" }]; export default () => navigation.map(item => <a href={item.href}>Home</a>)',
      ],
    ])('reports %s', (_description, code) => {
      const reports = linter.verify(code, config, { filename: 'foo.js' })
      expect(reports).toHaveLength(1)
      expect(reports[0]).toMatchObject({
        ruleId: 'no-html-link-for-pages',
        nodeType: 'JSXOpeningElement',
        message:
          'Do not use an `<a>` element to navigate to `/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages',
      })
    })

    it.each([
      ['unknown href', 'export default ({ href }) => <a href={href}>Home</a>'],
      [
        'shadowed constant',
        'const href = "/"; export default (href) => <a href={href}>Home</a>',
      ],
      [
        'reassigned href',
        'let href = "/"; href = getHref(); export default () => <a href={href}>Home</a>',
      ],
      [
        'unknown map receiver',
        'export default ({ navigation }) => navigation.map(item => <a href={item.href}>Home</a>)',
      ],
      [
        'external mapped href',
        'const navigation = [{ href: "https://example.com" }, { href: "//example.com" }]; export default () => navigation.map(item => <a href={item.href}>Home</a>)',
      ],
      [
        'hash mapped href',
        'const navigation = [{ href: "#heading" }]; export default () => navigation.map(item => <a href={item.href}>Home</a>)',
      ],
      [
        'download',
        'const href = "/"; export default () => <a href={href} download>Home</a>',
      ],
      [
        'new tab',
        'const href = "/"; export default () => <a href={href} target="_blank">Home</a>',
      ],
      [
        'expression new tab',
        'const href = "/"; export default () => <a href={href} target={"_blank"}>Home</a>',
      ],
      [
        'non-string hrefs',
        'export default () => <><a href /><a href={null} /><a href={123} /><a href={{}} /></>',
      ],
      [
        'mutated map receiver',
        'const navigation = [{ href: "/" }]; navigation.push({ href: getHref() }); export default () => navigation.map(item => <a href={item.href}>Home</a>)',
      ],
      [
        'reassigned map parameter',
        'const navigation = [{ href: "/" }]; export default () => navigation.map(item => { item = getItem(); return <a href={item.href}>Home</a> })',
      ],
      [
        'mutated map parameter',
        'const navigation = [{ href: "/" }]; export default () => navigation.map(item => { item.href = "https://example.com"; return <a href={item.href}>Home</a> })',
      ],
      [
        'escaped map parameter',
        'const navigation = [{ href: "/" }]; export default () => navigation.map(item => { update(item); return <a href={item.href}>Home</a> })',
      ],
      [
        'shadowed map parameter',
        'const navigation = [{ href: "/" }]; export default () => navigation.map(item => { return function Inner(item) { return <a href={item.href}>Home</a> } })',
      ],
    ])('ignores %s', (_description, code) => {
      expect(linter.verify(code, config, { filename: 'foo.js' })).toEqual([])
    })
  })

  it('does not print warning when there are "pages" or "app" directories with rootDir in context settings', function () {
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation()
    linters.withNestedPages.verify(
      validCode,
      linterConfigWithNestedContentRootDirDirectory,
      { filename: 'foo.js' }
    )
    expect(consoleSpy).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
  })
  it('prints warning when there are no "pages" or "app" directories', function () {
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation()
    linters.withoutPages.verify(validCode, linterConfig, {
      filename: 'foo.js',
    })
    expect(consoleSpy).toHaveBeenCalledWith(
      `Pages directory cannot be found at ${path.join(
        withoutPagesDir,
        'pages'
      )} or ${path.join(
        withoutPagesDir,
        'src',
        'pages'
      )}. If using a custom path, please configure with the \`no-html-link-for-pages\` rule in your eslint config file.`
    )
    consoleSpy.mockRestore()
  })
  it('does not print warning when there is "app" directory and no "pages" directory', function () {
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation()
    linters.withApp.verify(validCode, linterConfig, {
      filename: 'foo.js',
    })
    expect(consoleSpy).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
  })
  it('valid link element', function () {
    const report = linters.withCustomPages.verify(
      validCode,
      linterConfigWithCustomDirectory,
      { filename: 'foo.js' }
    )
    assert.deepEqual(report, [])
  })
  it('valid link element with multiple directories', function () {
    const report = linters.withCustomPages.verify(
      validCode,
      linterConfigWithMultipleDirectories,
      { filename: 'foo.js' }
    )
    assert.deepEqual(report, [])
  })
  it('valid anchor element', function () {
    const report = linters.withCustomPages.verify(
      validAnchorCode,
      linterConfigWithCustomDirectory,
      { filename: 'foo.js' }
    )
    assert.deepEqual(report, [])
  })
  it('valid external link element', function () {
    const report = linters.withCustomPages.verify(
      validExternalLinkCode,
      linterConfigWithCustomDirectory,
      { filename: 'foo.js' }
    )
    assert.deepEqual(report, [])
  })
  it('valid download link element', function () {
    const report = linters.withCustomPages.verify(
      validDownloadLinkCode,
      linterConfigWithCustomDirectory,
      { filename: 'foo.js' }
    )
    assert.deepEqual(report, [])
  })
  it('valid target="_blank" link element', function () {
    const report = linters.withCustomPages.verify(
      validTargetBlankLinkCode,
      linterConfigWithCustomDirectory,
      { filename: 'foo.js' }
    )
    assert.deepEqual(report, [])
  })
  it('valid public file link element', function () {
    const report = linters.withCustomPages.verify(
      validPublicFile,
      linterConfigWithCustomDirectory,
      { filename: 'foo.js' }
    )
    assert.deepEqual(report, [])
  })
  it('invalid static route', function () {
    const [report] = linters.withCustomPages.verify(
      invalidStaticCode,
      linterConfigWithCustomDirectory,
      { filename: 'foo.js' }
    )
    assert.notEqual(report, undefined, 'No lint errors found.')
    assert.equal(
      report.message,
      'Do not use an `<a>` element to navigate to `/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages'
    )
  })
  it('invalid dynamic route', function () {
    const [report] = linters.withCustomPages.verify(
      invalidDynamicCode,
      linterConfigWithCustomDirectory,
      { filename: 'foo.js' }
    )
    assert.notEqual(report, undefined, 'No lint errors found.')
    assert.equal(
      report.message,
      'Do not use an `<a>` element to navigate to `/list/foo/bar/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages'
    )
    const secondReports = linters.withCustomPages.verify(
      secondNonMatchingDynamicCode,
      linterConfigWithCustomDirectory,
      { filename: 'foo.js' }
    )
    assert.deepEqual(secondReports, [])
    const thirdReports = linters.withCustomPages.verify(
      thirdNonMatchingDynamicCode,
      linterConfigWithCustomDirectory,
      { filename: 'foo.js' }
    )
    assert.deepEqual(thirdReports, [])
  })
  it('valid link element with appDir', function () {
    const report = linters.withApp.verify(validCode, linterConfig, {
      filename: 'foo.js',
    })
    assert.deepEqual(report, [])
  })
  it('valid link element with multiple directories with appDir', function () {
    const report = linters.withApp.verify(validCode, linterConfig, {
      filename: 'foo.js',
    })
    assert.deepEqual(report, [])
  })
  it('valid anchor element with appDir', function () {
    const report = linters.withApp.verify(validAnchorCode, linterConfig, {
      filename: 'foo.js',
    })
    assert.deepEqual(report, [])
  })
  it('valid external link element with appDir', function () {
    const report = linters.withApp.verify(validExternalLinkCode, linterConfig, {
      filename: 'foo.js',
    })
    assert.deepEqual(report, [])
  })
  it('valid download link element with appDir', function () {
    const report = linters.withApp.verify(validDownloadLinkCode, linterConfig, {
      filename: 'foo.js',
    })
    assert.deepEqual(report, [])
  })
  it('valid target="_blank" link element with appDir', function () {
    const report = linters.withApp.verify(
      validTargetBlankLinkCode,
      linterConfig,
      { filename: 'foo.js' }
    )
    assert.deepEqual(report, [])
  })
  it('valid public file link element with appDir', function () {
    const report = linters.withApp.verify(validPublicFile, linterConfig, {
      filename: 'foo.js',
    })
    assert.deepEqual(report, [])
  })
  it('invalid static route with appDir', function () {
    const [report] = linters.withApp.verify(invalidStaticCode, linterConfig, {
      filename: 'foo.js',
    })
    assert.notEqual(report, undefined, 'No lint errors found.')
    assert.equal(
      report.message,
      'Do not use an `<a>` element to navigate to `/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages'
    )
  })
  it('invalid dynamic route with appDir', function () {
    const [report] = linters.withApp.verify(invalidDynamicCode, linterConfig, {
      filename: 'foo.js',
    })
    assert.notEqual(report, undefined, 'No lint errors found.')
    assert.equal(
      report.message,
      'Do not use an `<a>` element to navigate to `/list/foo/bar/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages'
    )
    const secondReports = linters.withApp.verify(
      secondNonMatchingDynamicCode,
      linterConfig,
      { filename: 'foo.js' }
    )
    assert.deepEqual(secondReports, [])
    const thirdReports = linters.withApp.verify(
      thirdNonMatchingDynamicCode,
      linterConfig,
      { filename: 'foo.js' }
    )
    assert.deepEqual(thirdReports, [])
  })
  it('valid intercepted route with appDir', function () {
    const report = linters.withApp.verify(
      validInterceptedRouteCode,
      linterConfig,
      { filename: 'foo.js' }
    )
    assert.deepEqual(report, [])
  })
  it('invalid intercepted route with appDir', function () {
    const [report] = linters.withApp.verify(
      invalidInterceptedRouteCode,
      linterConfig,
      { filename: 'foo.js' }
    )
    assert.notEqual(report, undefined, 'No lint errors found.')
    assert.equal(
      report.message,
      'Do not use an `<a>` element to navigate to `/photo/1/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages'
    )
  })

  describe('pageExtensions support', () => {
    const tempDirs: string[] = []

    function createTempProject(files: Record<string, string>) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-eslint-ext-'))
      tempDirs.push(dir)
      for (const [relPath, content] of Object.entries(files)) {
        const fullPath = path.join(dir, relPath)
        fs.mkdirSync(path.dirname(fullPath), { recursive: true })
        fs.writeFileSync(fullPath, content, 'utf8')
      }
      const linter = new Linter({ cwd: dir, configType: 'eslintrc' })
      linter.defineRules({ 'no-html-link-for-pages': NextESLintRule })
      return { dir, linter }
    }

    afterAll(() => {
      for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('honors custom pageExtensions via settings.next.pageExtensions in pages dir', () => {
      const { linter } = createTempProject({
        'pages/index.page.tsx':
          'export default function Home() { return null }',
        'pages/about.page.tsx':
          'export default function About() { return null }',
        'pages/list.page.tsx/[id].page.tsx':
          'export default function Item() { return null }',
        'pages/components/Button.tsx':
          'export function Button() { return null }',
      })

      const config = {
        ...linterConfig,
        settings: {
          next: {
            pageExtensions: ['page.tsx', 'page.ts'],
          },
        },
      }

      const reports = linter.verify(
        `
        export default function Test() {
          return (
            <div>
              <a href="/">Home</a>
              <a href="/about">About</a>
              <a href="/list.page.tsx/123">Item</a>
              <a href="/list">Directory basename</a>
              <a href="/about.page">Not a page</a>
              <a href="/components/Button">Colocated component</a>
            </div>
          )
        }
        `,
        config,
        { filename: 'foo.js' }
      )

      expect(reports).toHaveLength(3)
      expect(reports.map((r) => r.message)).toEqual([
        'Do not use an `<a>` element to navigate to `/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages',
        'Do not use an `<a>` element to navigate to `/about/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages',
        'Do not use an `<a>` element to navigate to `/list.page.tsx/123/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages',
      ])
    })

    it('honors custom pageExtensions including mdx and nested app routes', () => {
      const { linter } = createTempProject({
        'app/page.mdx': '# Home',
        'app/dashboard/layout.tsx':
          'export default function Layout({ children }) { return children }',
        'app/dashboard/settings/page.mdx': '# Settings',
      })

      const config = {
        ...linterConfig,
        settings: {
          next: {
            pageExtensions: ['tsx', 'ts', 'jsx', 'js', 'mdx'],
          },
        },
      }

      const reports = linter.verify(
        `
        export default function Test() {
          return (
            <div>
              <a href="/">Home</a>
              <a href="/dashboard/settings">Settings</a>
              <a href="/dashboard/layout">Layout</a>
            </div>
          )
        }
        `,
        config,
        { filename: 'foo.js' }
      )

      expect(reports).toHaveLength(2)
      expect(reports.map((r) => r.message)).toEqual([
        'Do not use an `<a>` element to navigate to `/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages',
        'Do not use an `<a>` element to navigate to `/dashboard/settings/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages',
      ])
    })

    it('honors compound pageExtensions from next.config.mjs in the app directory', () => {
      const { linter } = createTempProject({
        'next.config.mjs': `export default { pageExtensions: ['page.tsx'] }`,
        'app/docs/page.page.tsx':
          'export default function Docs() { return null }',
        'app/docs/Helper.tsx': 'export function Helper() { return null }',
      })

      const reports = linter.verify(
        `
        export default function Test() {
          return (
            <div>
              <a href="/docs">Docs</a>
              <a href="/docs/page">Wrong</a>
              <a href="/docs/Helper">Helper</a>
            </div>
          )
        }
        `,
        linterConfig,
        { filename: 'foo.js' }
      )

      expect(reports).toHaveLength(1)
      expect(reports[0].message).toBe(
        'Do not use an `<a>` element to navigate to `/docs/`. Use `<Link />` from `next/link` instead. See: https://nextjs.org/docs/messages/no-html-link-for-pages'
      )
    })

    it('reads pageExtensions automatically from next.config.js (object and function with a literal array)', () => {
      const objProject = createTempProject({
        'next.config.js': `module.exports = { pageExtensions: ['page.tsx'] }`,
        'pages/about.page.tsx':
          'export default function About() { return null }',
        'pages/ignored.tsx':
          'export default function Ignored() { return null }',
      })

      const fnProject = createTempProject({
        'next.config.js': `module.exports = () => ({ pageExtensions: ['tsx', 'mdx'] })`,
        'pages/docs.mdx': '# Docs',
        'pages/home.tsx': 'export default function Home() { return null }',
      })

      const objReports = objProject.linter.verify(
        `<><a href="/about">About</a><a href="/about.page">Wrong</a><a href="/ignored">Ignored</a></>`,
        linterConfig,
        { filename: 'foo.js' }
      )
      expect(objReports).toHaveLength(1)
      expect(objReports[0].message).toContain('`/about/`')

      const fnReports = fnProject.linter.verify(
        `<><a href="/docs">Docs</a><a href="/home">Home</a></>`,
        linterConfig,
        { filename: 'foo.js' }
      )
      expect(fnReports).toHaveLength(2)
    })

    it('reads pageExtensions automatically from next.config.mjs and next.config.ts', () => {
      const mjsProject = createTempProject({
        'next.config.mjs': `
          import createMDX from '@next/mdx'
          const example = "{ pageExtensions: ['tsx'] }"
          const nextConfig = {
            pageExtensions: ['js', 'jsx', 'mdx'],
          }
          export default nextConfig
        `,
        'pages/guide.mdx': '# Guide',
      })

      const tsProject = createTempProject({
        'next.config.ts': `
          import type { NextConfig } from 'next'
          const nextConfig: NextConfig = {
            // custom extension for colocated tests
            pageExtensions: [
              'page.tsx',
              'page.ts', // trailing comma
            ],
          }
          export default nextConfig
        `,
        'pages/about.page.tsx':
          'export default function About() { return null }',
        'pages/about.test.tsx':
          'export default function Test() { return null }',
      })

      const mjsReports = mjsProject.linter.verify(
        `<a href="/guide">Guide</a>`,
        linterConfig,
        { filename: 'foo.js' }
      )
      expect(mjsReports).toHaveLength(1)
      expect(mjsReports[0].message).toContain('`/guide/`')

      const tsReports = tsProject.linter.verify(
        `<><a href="/about">About</a><a href="/about.test">Test</a></>`,
        linterConfig,
        { filename: 'foo.js' }
      )
      expect(tsReports).toHaveLength(1)
      expect(tsReports[0].message).toContain('`/about/`')
    })

    it('lets settings.next.pageExtensions override next.config.js', () => {
      const { linter } = createTempProject({
        'next.config.js': `module.exports = { pageExtensions: ['tsx'] }`,
        'pages/guide.mdx': '# Guide',
      })

      const reportsWithoutOverride = linter.verify(
        `<a href="/guide">Guide</a>`,
        linterConfig,
        { filename: 'foo.js' }
      )
      expect(reportsWithoutOverride).toHaveLength(0)

      const reportsWithOverride = linter.verify(
        `<a href="/guide">Guide</a>`,
        {
          ...linterConfig,
          settings: {
            next: {
              pageExtensions: ['tsx', 'mdx'],
            },
          },
        },
        { filename: 'foo.js' }
      )
      expect(reportsWithOverride).toHaveLength(1)
      expect(reportsWithOverride[0].message).toContain('`/guide/`')
    })

    it('reads pageExtensions for a relative custom pages directory', () => {
      const { dir, linter } = createTempProject({
        'next.config.js': `module.exports = { pageExtensions: ['page.tsx'] }`,
        'custom-pages/contact.page.tsx':
          'export default function Contact() { return null }',
      })

      const reports = linter.verify(
        `<a href="/contact">Contact</a>`,
        {
          ...linterConfig,
          rules: {
            'no-html-link-for-pages': [
              2,
              path.relative(process.cwd(), path.join(dir, 'custom-pages')),
            ],
          },
        },
        { filename: 'foo.js' }
      )
      expect(reports).toHaveLength(1)
      expect(reports[0].message).toContain('`/contact/`')
    })

    it('never executes next.config.js and uses defaults for computed values', () => {
      const { dir, linter } = createTempProject({
        'next.config.js': `
          require('fs').writeFileSync(require('path').join(__dirname, 'executed'), '')
          module.exports = { pageExtensions: ['md' + 'x'] }
        `,
        'pages/home.tsx': '',
        'pages/guide.mdx': '',
      })

      const reports = linter.verify(
        `<><a href="/home" /><a href="/guide" /></>`,
        linterConfig,
        { filename: 'foo.js' }
      )

      expect(fs.existsSync(path.join(dir, 'executed'))).toBe(false)
      expect(reports).toHaveLength(1)
      expect(reports[0].message).toContain('`/home/`')
    })

    it('uses defaults for unresolved async config and accepts an explicit override', () => {
      const { linter } = createTempProject({
        'next.config.js': `module.exports = async () => {
          throw new Error('Configuration unavailable')
        }`,
        'src/pages/home.tsx': '',
        'src/pages/guide.mdx+': '',
        'src/pages/ignored.mdxx': '',
      })
      const source = `<><a href="/home" /><a href="/guide" /><a href="/ignored" /></>`
      const defaults = linter.verify(source, linterConfig)
      expect(defaults).toHaveLength(1)
      expect(defaults[0].message).toContain('`/home/`')

      const overridden = linter.verify(source, {
        ...linterConfig,
        settings: { next: { pageExtensions: ['mdx+'] } },
      })
      expect(overridden).toHaveLength(1)
      expect(overridden[0].message).toContain('`/guide/`')
    })

    it('keeps extensions separate across roots under ESLint flat config', () => {
      const { dir } = createTempProject({
        'first/next.config.js': `module.exports = { pageExtensions: ['mdx'] }`,
        'first/src/pages/guide.mdx': '',
        'first/src/pages/ignored.tsx': '',
        'second/next.config.js': `module.exports = { pageExtensions: ['route.tsx', 'tsx'] }`,
        'second/src/app/(docs)/api/route.route.tsx': '',
        'second/src/app/(docs)/v1.0/page.route.tsx': '',
        'second/src/app/(docs)/v1.0/helper.route.tsx': '',
        'second/src/app/_private/page.route.tsx': '',
        'second/src/app/unused/page.mdx': '',
      })
      const linter = new Linter({ cwd: dir })
      const reports = linter.verify(
        `<><a href="/guide#intro" /><a href="/api" /><a href="/v1.0?lang=en" /><a href="/v1x0" /><a href="/v1.0/helper" /><a href="/ignored" /><a href="/_private" /><a href="/unused" /></>`,
        {
          languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
          plugins: {
            next: { rules: { 'no-html-link-for-pages': NextESLintRule } },
          },
          settings: { next: { rootDir: path.join(dir, '*') } },
          rules: { 'next/no-html-link-for-pages': 'error' },
        },
        { filename: path.join(dir, 'foo.js') }
      )
      expect(
        reports.map(({ message }) => message.match(/`(\/[^`]+)`/)?.[1])
      ).toEqual(['/guide/', '/api/', '/v1.0/'])
    })

    it('distinguishes dynamic, required catch-all, and optional catch-all routes', () => {
      const { linter } = createTempProject({
        'pages/users/[id]/posts/[post].mdx': '',
        'pages/docs/[...slug].mdx': '',
        'pages/help/[[...slug]].mdx': '',
      })
      const routes = [
        '/users/1/posts/2',
        '/users/1/2',
        '/users/1/posts/2/extra',
        '/docs',
        '/docs/first/second',
        '/docs/file.pdf',
        '/help',
        '/help/topic',
      ]
      const reports = linter.verify(
        `<>${routes.map((route) => `<a href="${route}" />`).join('')}</>`,
        { ...linterConfig, settings: { next: { pageExtensions: ['mdx'] } } },
        { filename: 'foo.js' }
      )
      expect(
        reports.map(({ message }) => message.match(/`(\/[^`]+)`/)?.[1])
      ).toEqual([
        '/users/1/posts/2/',
        '/docs/first/second/',
        '/help/',
        '/help/topic/',
      ])
    })
  })
})
