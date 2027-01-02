import { walk, type Entry } from '../../lib/cycles'

const entries: Entry[] = ['p', 'q', 'r', 's', 't']

export default async function Page() {
  const results = await Promise.all(entries.map((entry) => walk(entry)))
  return (
    <div>
      {entries.map((entry, i) => (
        <p key={entry} id={`result-${entry}`}>
          {results[i]}
        </p>
      ))}
    </div>
  )
}
