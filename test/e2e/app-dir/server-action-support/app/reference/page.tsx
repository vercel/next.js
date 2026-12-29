'use client'

import { CallAction } from '../call-action'
import { getAction, innerAction } from './action'

// Only the client layer of this route has actions. The first button calls an
// action that it received in a response, instead of the one it imported. The
// second one keeps that action from being removed as unused.
export default function Page() {
  return (
    <>
      <CallAction
        id="reference"
        action={async () => {
          const action = await getAction()
          return action()
        }}
      />
      <CallAction id="reference-direct" action={innerAction} />
    </>
  )
}
