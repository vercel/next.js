import { item } from '../../../helper'

export async function GET(request, { params }) {
  return new Response(item((await params).id))
}
