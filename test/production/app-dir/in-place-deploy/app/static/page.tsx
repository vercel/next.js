export const dynamic = 'force-static'

export default function Page() {
  return <p id="version">{process.env.BUILD_VERSION}</p>
}
