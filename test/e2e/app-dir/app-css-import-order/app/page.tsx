import InstantDemo from '../components/demo/InstantDemo'
import DemoCall from '../components/demo/DemoCall'
import '../components/landing/base.css'
import './page.css'

export default function Page() {
  return (
    <main>
      <p className="box">hello world</p>
      <InstantDemo />
      <DemoCall />
    </main>
  )
}
