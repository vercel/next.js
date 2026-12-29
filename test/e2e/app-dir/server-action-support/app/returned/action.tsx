'use server'

import { CallAction } from '../call-action'

export async function getUI() {
  return (
    <CallAction
      id="inner"
      action={async () => {
        'use server'
        return 'called inner'
      }}
    />
  )
}
