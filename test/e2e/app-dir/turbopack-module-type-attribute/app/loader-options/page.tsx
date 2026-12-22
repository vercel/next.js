// The output of an inline loader is a separate module from an import of the
// same file without the attributes, and from the same loader with other options
import first from './loader-data.js' with {
  turbopackLoader: '../../options-replace-loader.js',
  turbopackLoaderOptions: '{"replace":"first"}',
}
import second from './loader-data.js' with {
  turbopackLoader: '../../options-replace-loader.js',
  turbopackLoaderOptions: '{"replace":"second"}',
}
import original from './loader-data.js'

export default function Page() {
  return (
    <>
      <p id="loader-first">{first}</p>
      <p id="loader-second">{second}</p>
      <p id="loader-original">{original}</p>
    </>
  )
}
