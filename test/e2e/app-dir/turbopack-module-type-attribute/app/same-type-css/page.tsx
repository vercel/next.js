// `css` is the type the built-in rules already pick for a `.css` file, so both
// imports resolve to the same module
import './global.css' with { turbopackModuleType: 'css' }
import './global.css'

export default function Page() {
  return <p id="module-type-css">styled</p>
}
