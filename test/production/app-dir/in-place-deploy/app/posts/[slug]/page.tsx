export const revalidate = 3600

export function generateStaticParams() {
  return [{ slug: 'prerendered' }]
}

export default function Page() {
  return (
    <>
      <p id="version">{process.env.BUILD_VERSION}</p>
      <p id="rendered-at">{Date.now()}</p>
    </>
  )
}
