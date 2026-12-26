// `turbopackModuleType` sets the module type directly, so `turbopackAs` would
// have no effect. Combining them is an error.
import data from '../data.jsonlike' with {
  turbopackAs: '*.js',
  turbopackModuleType: 'json',
}

export default function Page() {
  return <p>{data.greeting}</p>
}
