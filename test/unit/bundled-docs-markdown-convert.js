// Runs the docs converter in plain Node for bundled-docs-markdown.test.js. The
// converter loads an ESM-only MDX parser, which Jest's module system cannot
// import, so the test calls this script and reads its JSON output.
//
// stdin: { "source", "relativePath", "shared": { "<docs path>": "<mdx>" } }
//     or { "corpus": true } for every docs and error page in the repo.
const { readFileSync } = require('fs')
const { join } = require('path')
const glob = require('glob')
const {
  createConverter,
  childPages,
  docsPath,
} = require('../../packages/next/taskfile-docs.js')

const repoRoot = join(__dirname, '../..')
const docsRoot = join(repoRoot, 'docs')
const errorsRoot = join(repoRoot, 'errors')

async function main() {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  const toMarkdown = await createConverter()

  if (!input.corpus) {
    const shared = input.shared ?? {}
    const files = input.files ?? {}
    return toMarkdown(input.source, {
      relativePath: input.relativePath,
      readSource: (path) => shared[path] ?? null,
      children: childPages(
        input.relativePath,
        Object.keys(files),
        (file) => files[file]
      ),
    })
  }

  const sources = new Map()
  const docsFiles = glob.sync('**/*.mdx', { cwd: docsRoot })
  for (const file of docsFiles) {
    sources.set(docsPath(file), readFileSync(join(docsRoot, file), 'utf8'))
  }
  const readSource = (path) =>
    sources.get(path) ?? sources.get(`${path}/index`) ?? null
  const pages = [
    ...docsFiles.map((file) => ({
      root: docsRoot,
      file,
      name: `docs/${file}`,
    })),
    ...glob.sync('**/*.mdx', { cwd: errorsRoot }).map((file) => ({
      root: errorsRoot,
      file: `messages/${file}`,
      name: `errors/${file}`,
    })),
  ]
  const {
    createDocLinkRewriter,
  } = require('../../packages/next/taskfile-doc-links')
  const files = pages.map((page) => page.file)
  const rewrite = await createDocLinkRewriter(files, { mdx: false })
  const rewriteSource = await createDocLinkRewriter(files)
  return pages.map(({ root, file, name }) => {
    const source = readFileSync(
      join(root, root === errorsRoot ? file.slice('messages/'.length) : file),
      'utf8'
    )
    const shared = source
      .match(/^---\n[\s\S]*?\n---\n/)?.[0]
      .match(/^source:\s*(\S+)\s*$/m)
    return {
      name,
      file,
      // Compare the same link destinations when checking that prose survives.
      source: rewriteSource(source, file),
      // The docs PR job checks the files produced by the real copy_docs task.
      output: process.env.NEXT_TEST_BUNDLED_DOCS_DIR
        ? readFileSync(
            join(
              process.env.NEXT_TEST_BUNDLED_DOCS_DIR,
              file.replace(/\.mdx$/, '.md')
            ),
            'utf8'
          )
        : rewrite(
            toMarkdown(source, {
              relativePath: file,
              readSource,
              children:
                root === docsRoot
                  ? childPages(file, docsFiles, (child) =>
                      readFileSync(join(docsRoot, child), 'utf8')
                    )
                  : [],
            }),
            file
          ),
      // Whether a page that shares content found the page it names.
      sharedFound: shared ? readSource(shared[1]) !== null : null,
    }
  })
}

main().then(
  (result) => process.stdout.write(JSON.stringify(result)),
  (error) => {
    console.error(error)
    process.exit(1)
  }
)
