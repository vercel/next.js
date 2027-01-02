import { revalidatePath } from 'next/cache'

export async function POST() {
  revalidatePath('/prerender-shell-csp-nonce/page')
  return new Response(null, { status: 204 })
}
