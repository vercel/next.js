import fs from 'node:fs/promises'
import path from 'node:path'

/** @type {import('next').NextAdapter} */
const adapter = {
  name: 'emit-file-immutable-assets-test-adapter',
  modifyConfig(config) {
    config.supportsImmutableAssets = true
    return config
  },
  async onBuildComplete({ projectDir, outputs }) {
    await fs.writeFile(
      path.join(projectDir, 'build-complete.json'),
      JSON.stringify(outputs.staticFiles, null, 2)
    )
  },
}

export default adapter
