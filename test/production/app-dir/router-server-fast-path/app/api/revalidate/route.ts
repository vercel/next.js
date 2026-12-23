import { revalidatePath } from 'next/cache'
import { NextResponse } from 'next/server'

export async function POST() {
  revalidatePath('/static-page')
  revalidatePath('/index/index/a')
  return NextResponse.json({ revalidated: true })
}
