import { redirect } from 'next/navigation'

export const markdown = '# Action form\n'

export default function Page() {
  async function submit() {
    'use server'
    redirect('/static')
  }

  return (
    <form action={submit}>
      <button type="submit">Submit</button>
    </form>
  )
}
