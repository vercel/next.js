import { RuleTester } from 'eslint'
import { rules } from '@next/eslint-plugin-next'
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
})
