import { Suspense } from 'react'
import { ServerData } from '../../../../../../components/server-data'
import { save } from '../../../actions'

export default function Modal() {
  return (
    <div id="modal" style={{ position: 'fixed', top: 0, right: 0 }}>
      <form action={save}>
        <button id="save">Save</button>
      </form>
      <Suspense fallback={null}>
        <ServerData name="modal" />
      </Suspense>
    </div>
  )
}
