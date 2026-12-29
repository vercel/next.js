import { useRouter } from 'next/router'
import Shared from '../components/shared'
import { useRecordStyles } from '../components/record-styles'
import styles from '../styles/b.module.css'

export default function B() {
  const router = useRouter()
  useRecordStyles('b')
  return (
    <>
      <p id="b" className={styles.page}>
        b
      </p>
      <Shared id="b-shared" />
      <p id="b-ready">{router.isReady ? 'ready' : 'not-ready'}</p>
    </>
  )
}
