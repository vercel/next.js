import { Linter, RuleTester } from 'eslint'
import { rules } from '@next/eslint-plugin-next'
import fs from 'fs'
import os from 'os'
import path from 'path'

const NextESLintRule = rules['no-page-custom-font']

const filename = 'pages/_document.js'

// An existing directory, used as `settings.next.rootDir` (it's resolved with a glob).
const subProjectDir = path.join(__dirname, 'with-app-dir')

const singlePageMessage =
  'Custom fonts not added in `pages/_document.js` will only load for a single page. This is discouraged. See: https://nextjs.org/docs/messages/no-page-custom-font'

const layoutWithGoogleFont = `
  export default function RootLayout({ children }) {
    return (
      <html lang="en">
        <head>
          <link
            href="https://fonts.googleapis.com/css2?family=Inter&display=swap"
            rel="stylesheet"
          />
        </head>
        <body>{children}</body>
      </html>
    )
  }
`

const pageWithGoogleFont = `
  export default function Page() {
    return (
      <div>
        <link
          href="https://fonts.googleapis.com/css2?family=Inter&display=swap"
          rel="stylesheet"
        />
      </div>
    )
  }
`

// The App Router has no `pages/_document.js`; fonts belong in the root layout
// (or `next/font`), so the rule does not apply to files in the `app` directory.
const appDirValid = [
  'app/layout.js',
  'app/layout.tsx',
  'src/app/layout.tsx',
  path.join(process.cwd(), 'app/layout.tsx'),
  path.join(process.cwd(), 'src/app/layout.tsx'),
  'app\\layout.tsx',
].map((appFilename) => ({ code: layoutWithGoogleFont, filename: appFilename }))

const appDirInvalid = [
  // Pages Router files, including a route named `app` inside `pages`.
  'pages/app/index.tsx',
  'src/pages/index.tsx',
  // An `app` folder above the project root isn't the App Router directory.
  '/work/app/pages/index.js',
  // Without `settings.next.rootDir`, a nested project's `app` dir isn't
  // recognized from a monorepo root, so the existing behavior is kept.
  'apps/web/app/layout.tsx',
  // A nested Pages Router project in a directory named `app`, linted from a
  // parent directory without `settings.next.rootDir`.
  'app/pages/index.js',
  'app/src/pages/index.js',
].map((pagesFilename) => ({
  code: pageWithGoogleFont,
  filename: pagesFilename,
  errors: [{ message: singlePageMessage }],
}))

const tests = {
  valid: [
    {
      code: `import Document, { Html, Head } from "next/document";
    class MyDocument extends Document {
      render() {
        return (
          <Html>
            <Head>
              <link
                href="https://fonts.googleapis.com/css2?family=Krona+One&display=swap"
                rel="stylesheet"
              />
            </Head>
          </Html>
        );
      }
    }
    export default MyDocument;`,
      filename,
    },
    {
      code: `import NextDocument, { Html, Head } from "next/document";
    class Document extends NextDocument {
      render() {
        return (
          <Html>
            <Head>
              <link
                href="https://fonts.googleapis.com/css2?family=Krona+One&display=swap"
                rel="stylesheet"
              />
            </Head>
          </Html>
        );
      }
    }
    export default Document;
    `,
      filename,
    },
    {
      code: `export default function CustomDocument() {
      return (
        <Html>
          <Head>
            <link
              href="https://fonts.googleapis.com/css2?family=Krona+One&display=swap"
              rel="stylesheet"
            />
          </Head>
        </Html>
      )
    }`,
      filename,
    },
    {
      code: `function CustomDocument() {
      return (
        <Html>
          <Head>
            <link
              href="https://fonts.googleapis.com/css2?family=Krona+One&display=swap"
              rel="stylesheet"
            />
          </Head>
        </Html>
      )
    }

    export default CustomDocument;
    `,
      filename,
    },
    {
      code: `
      import Document, { Html, Head } from "next/document";
      class MyDocument {
        render() {
          return (
            <Html>
              <Head>
                <link
                  href="https://fonts.googleapis.com/css2?family=Krona+One&display=swap"
                  rel="stylesheet"
                />
              </Head>
            </Html>
          );
        }
      }

      export default MyDocument;`,
      filename,
    },
    {
      code: `export default function() {
      return (
        <Html>
          <Head>
            <link
              href="https://fonts.googleapis.com/css2?family=Krona+One&display=swap"
              rel="stylesheet"
            />
          </Head>
        </Html>
      )
    }`,
      filename,
    },
    ...appDirValid,
    {
      code: pageWithGoogleFont,
      filename: 'app/blog/page.tsx',
    },
    {
      code: layoutWithGoogleFont,
      filename: path.join(subProjectDir, 'app/layout.tsx'),
      settings: { next: { rootDir: subProjectDir } },
    },
    {
      code: layoutWithGoogleFont,
      filename: path.join(subProjectDir, 'src/app/layout.tsx'),
      settings: { next: { rootDir: subProjectDir } },
    },
    {
      code: layoutWithGoogleFont,
      filename: path.join(subProjectDir, 'app/pages/layout.tsx'),
      settings: { next: { rootDir: subProjectDir } },
    },
    {
      code: layoutWithGoogleFont,
      filename: path.join(subProjectDir, 'app/layout.tsx'),
      settings: {
        next: {
          rootDir: [path.join(__dirname, 'without-pages-dir'), subProjectDir],
        },
      },
    },
    {
      code: layoutWithGoogleFont,
      filename: path.join(subProjectDir, 'app/layout.tsx'),
      settings: {
        next: { rootDir: path.join(__dirname, 'with-app-*') },
      },
    },
    {
      code: layoutWithGoogleFont,
      filename: path.join(subProjectDir, 'app/layout.tsx'),
      settings: {
        next: { rootDir: path.relative(process.cwd(), subProjectDir) },
      },
    },
  ],

  invalid: [
    ...appDirInvalid,
    {
      code: pageWithGoogleFont,
      filename: path.join(subProjectDir, 'pages/index.tsx'),
      settings: { next: { rootDir: subProjectDir } },
      errors: [{ message: singlePageMessage }],
    },
    {
      code: `
      import Head from 'next/head'
      export default function IndexPage() {
        return (
          <div>
            <Head>
              <link
                href="https://fonts.googleapis.com/css2?family=Inter"
                rel="stylesheet"
              />
            </Head>
            <p>Hello world!</p>
          </div>
        )
      }
      `,
      filename: 'pages/index.tsx',
      errors: [
        {
          message:
            'Custom fonts not added in `pages/_document.js` will only load for a single page. This is discouraged. See: https://nextjs.org/docs/messages/no-page-custom-font',
          type: 'JSXOpeningElement',
        },
      ],
    },
    {
      code: `
      import Head from 'next/head'


      function Links() {
        return (
          <>
            <link
              href="https://fonts.googleapis.com/css2?family=Inter"
              rel="stylesheet"
            />
            <link
              href="https://fonts.googleapis.com/css2?family=Open+Sans"
              rel="stylesheet"
              />
          </>
        )
      }

      export default function IndexPage() {
        return (
          <div>
            <Head>
              <Links />
            </Head>
            <p>Hello world!</p>
          </div>
        )
      }
      `,
      filename,
      errors: [
        {
          message:
            'Using `<link />` outside of `<Head>` will disable automatic font optimization. This is discouraged. See: https://nextjs.org/docs/messages/no-page-custom-font',
        },
        {
          message:
            'Using `<link />` outside of `<Head>` will disable automatic font optimization. This is discouraged. See: https://nextjs.org/docs/messages/no-page-custom-font',
        },
      ],
    },
  ],
}

describe('no-page-custom-font', () => {
  new RuleTester({
    languageOptions: {
      ecmaVersion: 2018,
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: {
          modules: true,
          jsx: true,
        },
      },
    },
  }).run('eslint', NextESLintRule, tests)

  function createFlatConfig(nextSettings: Record<string, unknown> = {}) {
    return [
      {
        files: ['**/*.{js,jsx,ts,tsx}'],
        languageOptions: {
          ecmaVersion: 2018 as const,
          sourceType: 'module' as const,
          parserOptions: {
            ecmaFeatures: {
              modules: true,
              jsx: true,
            },
          },
        },
        plugins: {
          '@next/next': {
            rules: {
              'no-page-custom-font': NextESLintRule,
            },
          },
        },
        rules: {
          '@next/next/no-page-custom-font': 'warn' as const,
        },
        settings: {
          next: nextSettings,
        },
      },
    ]
  }

  it('resolves relative settings.next.rootDir against context.cwd', () => {
    const linter = new Linter({ cwd: __dirname })

    for (const rootDir of ['with-app-dir', 'with-app-*', ['with-app-dir']]) {
      const config = createFlatConfig({ rootDir })

      expect(
        linter.verify(layoutWithGoogleFont, config, {
          filename: path.join(subProjectDir, 'app/layout.tsx'),
        })
      ).toEqual([])

      expect(
        linter.verify(layoutWithGoogleFont, config, {
          filename: path.join(subProjectDir, 'app/pages/layout.tsx'),
        })
      ).toEqual([])

      const pagesMessages = linter.verify(pageWithGoogleFont, config, {
        filename: path.join(subProjectDir, 'pages/index.tsx'),
      })
      expect(pagesMessages).toHaveLength(1)
      expect(pagesMessages[0].message).toBe(singlePageMessage)
    }
  })

  it('handles symlinked cwd and filename paths', () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'no-page-custom-font-symlink-')
    )
    try {
      const realRoot = path.join(tmpDir, 'real-root')
      const linkRoot = path.join(tmpDir, 'link-root')
      fs.mkdirSync(realRoot)
      fs.symlinkSync(
        realRoot,
        linkRoot,
        process.platform === 'win32' ? 'junction' : 'dir'
      )

      const eslintrcConfig = {
        rules: {
          '@next/next/no-page-custom-font': 'warn' as const,
        },
        parserOptions: {
          ecmaVersion: 2018 as const,
          sourceType: 'module' as const,
          ecmaFeatures: {
            modules: true,
            jsx: true,
          },
        },
      }

      // Symlinked cwd with realpath filename.
      const linkLinter = new Linter({ cwd: linkRoot, configType: 'eslintrc' })
      linkLinter.defineRule('@next/next/no-page-custom-font', NextESLintRule)
      expect(
        linkLinter.verify(layoutWithGoogleFont, eslintrcConfig, {
          filename: path.join(realRoot, 'app/layout.tsx'),
        })
      ).toEqual([])
      const linkPagesMessages = linkLinter.verify(
        pageWithGoogleFont,
        eslintrcConfig,
        {
          filename: path.join(realRoot, 'pages/index.tsx'),
        }
      )
      expect(linkPagesMessages).toHaveLength(1)
      expect(linkPagesMessages[0].message).toBe(singlePageMessage)

      // Realpath cwd with symlinked filename.
      const realLinter = new Linter({ cwd: realRoot, configType: 'eslintrc' })
      realLinter.defineRule('@next/next/no-page-custom-font', NextESLintRule)
      expect(
        realLinter.verify(layoutWithGoogleFont, eslintrcConfig, {
          filename: path.join(linkRoot, 'app/layout.tsx'),
        })
      ).toEqual([])
      const realPagesMessages = realLinter.verify(
        pageWithGoogleFont,
        eslintrcConfig,
        {
          filename: path.join(linkRoot, 'pages/index.tsx'),
        }
      )
      expect(realPagesMessages).toHaveLength(1)
      expect(realPagesMessages[0].message).toBe(singlePageMessage)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('defers rootDir resolution until a Google Fonts link is encountered', () => {
    let rootDirReads = 0
    const nextSettings: Record<string, unknown> = {}
    Object.defineProperty(nextSettings, 'rootDir', {
      enumerable: true,
      get() {
        rootDirReads++
        return subProjectDir
      },
    })

    const linter = new Linter({ cwd: __dirname })
    const config = createFlatConfig(nextSettings)

    // Files without Google Fonts <link> elements should not inspect rootDir.
    expect(
      linter.verify(
        `export default function Page() {
          return <link rel="icon" href="/favicon.ico" />
        }`,
        config,
        { filename: path.join(subProjectDir, 'app/layout.tsx') }
      )
    ).toEqual([])
    expect(rootDirReads).toBe(0)

    // Multiple Google Fonts links in the same file resolve rootDir only once.
    const twoFontsLayout = `
      export default function RootLayout({ children }) {
        return (
          <html lang="en">
            <head>
              <link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet" />
              <link href="https://fonts.googleapis.com/css2?family=Roboto" rel="stylesheet" />
            </head>
            <body>{children}</body>
          </html>
        )
      }
    `
    expect(
      linter.verify(layoutWithGoogleFont, config, {
        filename: path.join(subProjectDir, 'app/layout.tsx'),
      })
    ).toEqual([])
    const readsForOneFont = rootDirReads
    expect(readsForOneFont).toBeGreaterThan(0)

    rootDirReads = 0
    expect(
      linter.verify(twoFontsLayout, config, {
        filename: path.join(subProjectDir, 'app/layout.tsx'),
      })
    ).toEqual([])
    expect(rootDirReads).toBe(readsForOneFont)
  })
})
