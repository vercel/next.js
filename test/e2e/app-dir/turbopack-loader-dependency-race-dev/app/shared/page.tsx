// The test rewrites this import to `../late.css`.
import '../early.css'

export default function Page() {
  return <p className="early-root late-root">shared</p>
}
