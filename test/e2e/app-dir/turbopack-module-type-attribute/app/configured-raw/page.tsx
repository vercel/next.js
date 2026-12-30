// `turbopack.rules` makes `*.raw.js` files raw text. `turbopackModuleType`
// overrides that for one import.
import rawValue from './value.raw.js'
import parsedValue from './value.raw.js' with {
  turbopackModuleType: 'ecmascript',
}

export default function Page() {
  return (
    <>
      <p id="configured-raw">{rawValue}</p>
      <p id="configured-raw-override">{parsedValue}</p>
    </>
  )
}
