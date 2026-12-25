console.log('evaluated handler: ordinary')

export const maxDuration = 30
export function helper() {
  return 'ordinary'
}
const options = () => new Response(null, { status: 204 })
export { options as OPTIONS }

export function GET() {
  return new Response(helper())
}
