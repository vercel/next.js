// The loader output must stay a separate module from an import of the same
// file without the attributes, and from the same loader with other options
import first from '../../data-loader-and-plain.js' with { turbopackLoader: 'test-replace-loader', turbopackLoaderOptions: '{"search":"PLACEHOLDER","replace":"first"}' }
import second from '../../data-loader-and-plain.js' with { turbopackLoader: 'test-replace-loader', turbopackLoaderOptions: '{"search":"PLACEHOLDER","replace":"second"}' }
import original from '../../data-loader-and-plain.js'

export default function Page() {
  return (
    <>
      <p id="loader-first">{first}</p>
      <p id="loader-second">{second}</p>
      <p id="loader-original">{original}</p>
    </>
  )
}
