// The output of an inline loader is a separate module from an import of the
// same file without the attributes, even with a module type that the file
// already has.
import loaderValue from './loader-data.js' with { turbopackLoader: '../../replace-loader.js', turbopackModuleType: 'ecmascript' }
import originalValue from './loader-data.js'

export default function Page() {
  return (
    <>
      <p id="loader-and-type">{loaderValue}</p>
      <p id="loader-and-type-original">{originalValue}</p>
    </>
  )
}
