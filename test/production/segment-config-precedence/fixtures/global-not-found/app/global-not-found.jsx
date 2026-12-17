export const runtime = 'edge'
export const preferredRegion = 'sfo1'
export const maxDuration = 67
export const revalidate = 37

export default function GlobalNotFound() {
  return (
    <html>
      <body>
        <p id="runtime">{process.env.NEXT_RUNTIME}</p>
      </body>
    </html>
  )
}
