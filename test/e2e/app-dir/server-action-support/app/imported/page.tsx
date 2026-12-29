'use client'

import { CallAction } from '../call-action'
import { importedAction } from './action'

export default function Page() {
  return <CallAction id="imported" action={importedAction} />
}
