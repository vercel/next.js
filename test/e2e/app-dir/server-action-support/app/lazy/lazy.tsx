import { CallAction } from '../call-action'

export function Lazy() {
  return (
    <CallAction
      id="lazy"
      action={async () => {
        'use server'
        return 'called lazy'
      }}
    />
  )
}
