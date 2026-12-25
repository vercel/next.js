import dynamic from 'next/dynamic'
import { useRouter } from 'next/router'
import Shared from '../components/shared'
import { useRecordStyles } from '../components/record-styles'
import styles from '../styles/a.module.css'

const Dynamic = dynamic(() => import('../components/dynamic'))

export default function A() {
  const router = useRouter()
  useRecordStyles('a')
  return (
    <>
      <p id="a" className={styles.page}>
        a
      </p>
      <Shared id="a-shared" />
      <p id="a-ready">{router.isReady ? 'ready' : 'not-ready'}</p>
      <Dynamic />
    </>
  )
}
