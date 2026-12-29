import { CallAction } from '../call-action'

// The client never imports this action. It only receives it as a prop.
export default function Page() {
  return (
    <CallAction
      id="prop"
      action={async () => {
        'use server'
        return 'called prop'
      }}
    />
  )
}
