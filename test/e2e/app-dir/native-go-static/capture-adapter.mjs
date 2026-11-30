import { writeFile } from 'node:fs/promises'

export default {
  name: 'capture-go-static',
  async onBuildComplete({ outputs }) {
    await writeFile(
      'adapter-outputs.json',
      JSON.stringify({
        prerenders: outputs.prerenders,
        appRoutes: outputs.appRoutes,
      })
    )
  },
}
