import { redirect } from 'next/navigation'

export default function HomePage() {
  async function chain() {
    'use server'
    redirect('/api/auth/sso?organization=example')
  }

  async function direct() {
    'use server'
    redirect(
      process.env.DIRECT_REDIRECT_TARGET ??
        'http://127.0.0.1:4000/authorize?case=direct'
    )
  }

  async function local() {
    'use server'
    redirect('/api/auth/sso?case=local')
  }

  return (
    <main>
      <h1>Server Action redirect header forwarding</h1>
      <form action={chain} id="chain">
        <button>Sign in with SSO</button>
      </form>
      <form action={direct} id="direct">
        <button>Direct external redirect control</button>
      </form>
      <form action={local} id="local">
        <button>Sign in via app-local chain</button>
      </form>
    </main>
  )
}
