import EsmRouter from 'next/router'
import { PagesCjsConsumer } from 'legacy-cjs-consumer/pages'

export default function PagesHome() {
  return (
    <main>
      <p>pages home</p>
      <PagesCjsConsumer esmRouter={EsmRouter} />
    </main>
  )
}
