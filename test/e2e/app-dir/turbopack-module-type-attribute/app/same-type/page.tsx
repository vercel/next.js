// A `turbopackModuleType` that the built-in rules already pick for the file is a
// no-op, so each pair of imports resolves to the same module.
import './global.css' with { turbopackModuleType: 'css' }
import './global.css'
import { shared as sharedWithType } from './shared.js' with { turbopackModuleType: 'ecmascript' }
import { shared } from './shared.js'

export default function Page() {
  return (
    <>
      <p id="module-type-css">styled</p>
      <p id="module-type-ecmascript">{String(sharedWithType === shared)}</p>
    </>
  )
}
