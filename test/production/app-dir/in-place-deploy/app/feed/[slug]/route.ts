export const revalidate = 3600

export function generateStaticParams() {
  return []
}

export function GET() {
  return new Response(`<p id="version">${process.env.BUILD_VERSION}</p>`)
}
