export default function Sidebar() {
  function Suspense({ children }) {
    return children
  }
  return (
    <Suspense>
      <span>Sidebar</span>
    </Suspense>
  )
}
