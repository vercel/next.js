import { revalidateTag } from 'next/cache'
import { itemTag } from '../item-tag'

export async function POST() {
  revalidateTag(itemTag('built'), { expire: 0 })
  return new Response('revalidated')
}
