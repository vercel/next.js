import { echo } from './actions'
import { ClientActions } from './client'

export default function WithActionPage() {
  const boundEcho = echo.bind(null, 'bound-ok')
  return <ClientActions boundEcho={boundEcho} />
}
