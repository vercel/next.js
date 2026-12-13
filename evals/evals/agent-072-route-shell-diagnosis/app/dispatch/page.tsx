import { Suspense } from 'react'
import { connection } from 'next/server'
import { getBoard, getJobs } from '../../lib/dispatch'

async function Jobs() {
  const jobs = await getJobs()
  return (
    <ul>
      {jobs.map((job) => (
        <li key={job}>{job}</li>
      ))}
    </ul>
  )
}

export default async function Dispatch() {
  await connection()
  const board = await getBoard()

  return (
    <main>
      <h1>Dispatch board</h1>
      <nav aria-label="Dispatch tools">
        <a href="/dispatch">Refresh board</a>
      </nav>
      <p>{board}</p>
      <Suspense fallback={<p>Loading jobs…</p>}>
        <Jobs />
      </Suspense>
    </main>
  )
}
