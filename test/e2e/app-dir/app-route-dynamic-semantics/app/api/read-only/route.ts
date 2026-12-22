import { cookies, draftMode } from 'next/headers'

export async function GET() {
  const cookieStore = await cookies()
  const draft = await draftMode()
  return Response.json({
    session: cookieStore.get('session')?.value ?? null,
    draftEnabled: draft.isEnabled,
  })
}
