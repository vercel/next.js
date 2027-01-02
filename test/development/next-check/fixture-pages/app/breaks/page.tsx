// What the check evaluates in this page throws.
function breaks() {
  performance.getEntriesByType = () => {
    throw new Error('broken by the page')
  }
}

export default function Page() {
  return (
    <main>
      <h1>Breaks</h1>
      <script dangerouslySetInnerHTML={{ __html: `(${breaks})()` }} />
    </main>
  )
}
