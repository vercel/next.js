import { revalidatePath } from 'next/cache'
import { cookies } from 'next/headers'

export const titleCookie = 'metadata-soft-nav-action-title'

export async function RevalidateTitle({ path }: { path: string }) {
  const title = (await cookies()).get(titleCookie)?.value ?? 'initial'

  async function revalidate(formData: FormData) {
    'use server'
    const cookieStore = await cookies()
    cookieStore.set(titleCookie, String(formData.get('title')))
    revalidatePath(path)
  }

  return (
    <form action={revalidate}>
      <p id="title-revision">{title}</p>
      <button name="title" value="Updated Title">
        Update title
      </button>
      <button name="title" value="remove">
        Remove title
      </button>
    </form>
  )
}
