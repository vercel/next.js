// Copies the stub `babel-plugin-react-compiler` to a directory outside of the
// project and links it into `node_modules`, so that Turbopack resolves it on an
// additional filesystem root instead of the project's own filesystem. This is
// the same shape as `next` living in pnpm's global virtual store.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const projectRoot = process.cwd()
const source = path.join(projectRoot, 'fixtures/additional-root')
const temporaryDirectory = await fs.realpath(os.tmpdir())
const destination = await fs.mkdtemp(
  path.join(temporaryDirectory, 'next-react-compiler-root-')
)
const plugin = path.join(destination, 'babel-plugin-react-compiler')
const link = path.join(projectRoot, 'node_modules/babel-plugin-react-compiler')

try {
  await fs.cp(source, destination, { recursive: true })

  await fs.rm(link, { recursive: true, force: true })
  await fs.symlink(plugin, link, 'junction')
} catch (error) {
  await fs.rm(destination, { recursive: true, force: true })
  throw error
}

process.stdout.write(`${destination}\n`)
