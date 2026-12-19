// Also with `turbopackLoader`, combining `turbopackAs` and
// `turbopackModuleType` is an error.
import value from '../../value.txt' with {
  turbopackLoader: '../../raw-loader.js',
  turbopackAs: '*.js',
  turbopackModuleType: 'ecmascript',
}

export default function Page() {
  return <p>{value}</p>
}
