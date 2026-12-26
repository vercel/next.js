import { headers } from 'next/headers'
import { redirect, RedirectType } from 'next/navigation'

export default function Page() {
  async function go(data: FormData) {
    'use server'
    const target = data.get('target')
    if (target === 'absolute') {
      const origin = (await headers()).get('origin')
      redirect(`${origin}/base/start#keep`)
    }
    if (target === 'vanished') redirect('/old')
    if (target === 'missing') redirect('/missing', RedirectType.replace)
    if (target === 'chain') redirect('/start#keep')
    if (target === 'handler') redirect('/via#old', RedirectType.replace)
    if (target === 'rewrite') redirect('/alias')
    if (target === 'both') redirect('/jump')
  }

  return (
    <form action={go}>
      {[
        'chain',
        'handler',
        'rewrite',
        'both',
        'absolute',
        'vanished',
        'missing',
      ].map((target) => (
        <button key={target} name="target" value={target}>
          {target}
        </button>
      ))}
    </form>
  )
}
