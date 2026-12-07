export const runtime = 'edge'

export function GET() {
  return new Response(process.env.NEXT_RUNTIME)
}
