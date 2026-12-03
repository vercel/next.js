import '../styles/configured.renamed-css'
// The prefix skips the configured loader but keeps the rule's `as`, so this is still CSS.
import '!!../styles/suppressed.renamed-css'

export default function Page() {
  return (
    <>
      <p id="configured">configured</p>
      <p id="suppressed">suppressed</p>
    </>
  )
}
