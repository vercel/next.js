// `ecmascript` is the type the built-in rules already pick for a `.js` file, so
// both imports resolve to the same module
import { shared as sharedWithType } from './shared.js' with { turbopackModuleType: 'ecmascript' }
import { shared } from './shared.js'

export default function Page() {
  return <p id="module-type-ecmascript">{String(sharedWithType === shared)}</p>
}
