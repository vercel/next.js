export function generateStaticParams() {
  return [{ slug: 'built' }]
}

export async function GET(request, { params }) {
  return new Response((await params).slug)
}
