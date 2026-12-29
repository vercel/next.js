import { CallAction } from '../call-action'
import { getUI } from './action'

export default function Page() {
  return <CallAction id="returned" action={getUI} />
}
