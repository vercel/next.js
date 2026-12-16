// `turbopackAs` without `turbopackLoader` renames the file, so the configured
// `*.replaced.js` loader rule applies to it
import value from './value.data' with { turbopackAs: '*.replaced.js' }

export default function Page() {
  return <p id="as-rule">{value}</p>
}
