const cfg = {
  dynamic: 'force-dynamic',
  revalidate: 60,
  preferredRegion: 'home',
  instant: true,
  fetchCache: 'auto',
  runtime: 'nodejs',
  experimental_ppr: true,
  unstable_dynamicStaleTime: 60,
  unrelated: 1,
}

// A renamed property still binds the config name, so it is rejected.
export const { x: dynamic } = cfg

// A default value does not change which name is bound.
export const { revalidate = 60 } = cfg

// Array patterns bind their element names.
export const [preferredRegion] = ['home']

// Every config name a single pattern binds is reported; the non-reserved name
// in the same pattern is not.
export const { instant, unrelated } = cfg

// Two reserved names in one pattern produce two messages.
export const { fetchCache, runtime } = cfg

// The names only the app reader accepts are reported as well.
export const { experimental_ppr, unstable_dynamicStaleTime } = cfg

// `config` is the pages-style object, so its message suggests the object form.
export const { config } = cfg

// A `let` declaration is reported the same way.
export let { maxDuration = 10 } = cfg

// A comment between `export` and the declaration keyword does not hide it.
export /* still a route segment config */ const { prefetch = 'auto' } = cfg

export default function Page() {
  return <p>Hello</p>
}
