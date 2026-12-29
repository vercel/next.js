import { AppCjsConsumer } from 'legacy-cjs-consumer/app'
import { MyNextWidget } from 'my-next/dist/client/widget'
import { ActionClient } from './action-client'

export default function Page() {
  return (
    <main>
      <p>app home</p>
      <AppCjsConsumer />
      <MyNextWidget />
      <ActionClient />
    </main>
  )
}
