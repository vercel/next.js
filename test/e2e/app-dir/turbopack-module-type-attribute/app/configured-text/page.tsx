// `turbopack.rules` runs a loader on `*.replaced.txt` files and makes them
// text. Requesting `text` again changes nothing, so the loader still runs.
import replacedText from './notes.replaced.txt'
import replacedTextWithType from './notes.replaced.txt' with { turbopackModuleType: 'text' }

export default function Page() {
  return (
    <>
      <p id="configured-text">{replacedText}</p>
      <p id="configured-text-same">{replacedTextWithType}</p>
    </>
  )
}
