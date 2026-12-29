import { CallAction } from '../call-action'

// The only action of this route is in the loading state, which is shown before
// the page has streamed in.
export default function Loading() {
  return (
    <CallAction
      id="loading"
      action={async () => {
        'use server'
        return 'called loading'
      }}
    />
  )
}
