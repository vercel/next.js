import { item } from '../../../helper'

export const maxDuration = 30

export async function GET(request, { params }) {
  return new Response(item((await params).id))
}
