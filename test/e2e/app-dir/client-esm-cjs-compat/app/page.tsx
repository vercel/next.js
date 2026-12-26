import { AppCjsConsumer } from 'legacy-cjs-consumer/app'
import { MyNextWidget } from 'my-next/dist/client/widget'

export default function Page() {
  return (
    <main>
      <p>app home</p>
      <AppCjsConsumer />
      <MyNextWidget />
    </main>
  )
}
