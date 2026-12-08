import fs from 'fs'

// @ts-check
/** @type {import('next').NextAdapter} */
const adapter = {
  name: 'adapter-pages-index',
  async onBuildComplete(ctx) {
    await fs.promises.writeFile(
      'build-complete.json',
      JSON.stringify(ctx, null, 2)
    )
  },
}

export default adapter
