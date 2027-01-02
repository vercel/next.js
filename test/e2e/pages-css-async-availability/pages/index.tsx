import dynamic from 'next/dynamic'
import 'css-lib/g1.css'
import 'css-lib/g2.css'
import 'css-lib/g3.css'
import 'css-lib/g4.css'

const Panel = dynamic(() => import('../components/panel'))

export default function Page() {
  return (
    <main>
      <p id="overridden-by-g2">g2</p>
      <p id="overridden-by-g3">g3</p>
      <p id="overridden-by-g4">g4</p>
      <Panel />
    </main>
  )
}
