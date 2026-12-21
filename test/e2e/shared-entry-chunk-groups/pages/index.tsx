import dynamic from 'next/dynamic'
import { Counter } from '../components/counter'

const Lazy = dynamic(() => import('../components/lazy'))

export default function Page() {
  return (
    <>
      <Counter name="index" />
      <Lazy />
    </>
  )
}
