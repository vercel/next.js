// `turbopack.rules` runs a loader on `*.replaced.txt` files and makes them
// text. `turbopackModuleType` is used instead of the rules, even when it is
// the same type, so the loader doesn't run for that import.
import replacedText from './notes.replaced.txt'
import textWithType from './notes.replaced.txt' with {
  turbopackModuleType: 'text',
}

export default function Page() {
  return (
    <>
      <p id="configured-text">{replacedText}</p>
      <p id="configured-text-with-type">{textWithType}</p>
    </>
  )
}
