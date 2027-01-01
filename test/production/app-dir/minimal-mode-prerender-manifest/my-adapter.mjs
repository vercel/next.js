import { writeFileSync } from 'fs'

let capabilityCalls = 0

/** @type {import('next').NextAdapter} */
export default {
  name: 'minimal-mode-prerender-manifest',
  getCapabilities() {
    capabilityCalls++
    return process.env.NEXT_TEST_MINIMAL_MODE_ONLY === '0'
      ? {}
      : { minimalModeOnly: true }
  },
  onBuildComplete({ outputs }) {
    writeFileSync('capability-calls.json', JSON.stringify(capabilityCalls))
    writeFileSync('prerenders.json', JSON.stringify(outputs.prerenders))
  },
}
