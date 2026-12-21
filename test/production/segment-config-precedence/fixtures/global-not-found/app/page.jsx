export const runtime = 'nodejs'
export const maxDuration = 71
export const revalidate = 41

export default function Page() {
  return <p id="runtime">{process.env.NEXT_RUNTIME}</p>
}
