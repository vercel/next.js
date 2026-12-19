const items = Array.from({ length: 500 }, (_, i) => i)

export function LargeList() {
  return (
    <ul id="large-list">
      {items.map((i) => (
        <li key={i}>Item number {i} in a list that is large</li>
      ))}
    </ul>
  )
}
