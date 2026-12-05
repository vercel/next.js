export default function ResponsivePage() {
  return (
    <main>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))',
          gridAutoRows: 40,
        }}
      >
        <div>First</div>
        <div>Second</div>
        <div id="third" hidden>
          Third
        </div>
      </div>
      <footer>End of list</footer>
    </main>
  )
}
