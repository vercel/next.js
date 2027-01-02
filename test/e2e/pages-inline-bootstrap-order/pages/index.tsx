import { useState } from 'react'
import styles from './index.module.css'

export default function Page() {
  const [count, setCount] = useState(0)
  return (
    <>
      <p className={styles.title}>hello world</p>
      <button id="increment" onClick={() => setCount((c) => c + 1)}>
        count: {count}
      </button>
    </>
  )
}
