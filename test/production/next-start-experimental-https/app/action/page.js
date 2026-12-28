import { redirectAction } from './actions'

export default function Page() {
  return (
    <form action={redirectAction}>
      <button id="redirect-action">Redirect</button>
    </form>
  )
}
