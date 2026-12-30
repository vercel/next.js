export default function HomePage() {
  async function submit() {
    'use server'
  }

  return (
    <form action={submit}>
      <button type="submit">Submit</button>
    </form>
  )
}
