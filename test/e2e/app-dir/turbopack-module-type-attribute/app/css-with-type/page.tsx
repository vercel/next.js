// A `.css` file imported with `turbopackModuleType: 'css'` and without the
// attribute: the attribute creates its own module next to the one the rules
// create
import './global.css' with { turbopackModuleType: 'css' }
import './global.css'

export default function Page() {
  return <p id="module-type-css">styled</p>
}
