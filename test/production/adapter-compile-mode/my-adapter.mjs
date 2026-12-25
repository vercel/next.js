import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** @type {import('next').NextAdapter} */
const adapter = {
  name: 'compile-mode-test',
  async onBuildComplete({ outputs, projectDir }) {
    // Consumers must be able to read every file advertised as a static output.
    for (const { filePath } of outputs.staticFiles) {
      await readFile(filePath)
    }
    await writeFile(
      path.join(projectDir, 'build-complete.json'),
      JSON.stringify(outputs)
    )
  },
}

export default adapter
