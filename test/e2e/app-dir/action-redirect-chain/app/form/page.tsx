import { headers } from 'next/headers'
import { redirect } from 'next/navigation'

export default function Form() {
  async function go(data: FormData) {
    'use server'
    if (data.get('target') === 'absolute') {
      const origin = (await headers()).get('origin')
      redirect(`${origin}/start#keep`)
    }
    if (data.get('target') === 'home') redirect('./root#anchor')
    redirect('./start#keep')
  }

  return (
    <form action={go}>
      <button name="target" value="relative">
        Relative
      </button>
      <button name="target" value="home">
        Home
      </button>
      <button name="target" value="absolute">
        Absolute
      </button>
    </form>
  )
}
