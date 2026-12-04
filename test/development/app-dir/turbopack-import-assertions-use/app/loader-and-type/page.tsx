// The loader output must stay a separate module from an import of the same
// file without the attributes, even though `ecmascript` is the type the file
// already has
import replaced from '../../data-loader-and-type.js' with { turbopackLoader: 'test-replace-loader', turbopackLoaderOptions: '{"search":"PLACEHOLDER","replace":"replaced by the loader"}', turbopackModuleType: 'ecmascript' }
import original from '../../data-loader-and-type.js'

export default function Page() {
  return (
    <>
      <p id="loader-and-type">{replaced}</p>
      <p id="loader-and-type-original">{original}</p>
    </>
  )
}
