import { NextResponse } from 'next/server'
import { updateTag } from 'next/cache'

export async function POST() {
  updateTag('posts')
  return NextResponse.json({ revalidated: true })
}
