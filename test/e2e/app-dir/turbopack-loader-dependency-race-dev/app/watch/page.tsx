// Reads `shared.json` through Turbopack itself, so the file is watched.
import data from '../shared.json'

export default function Page() {
  return <p id="watch">{data.css}</p>
}
