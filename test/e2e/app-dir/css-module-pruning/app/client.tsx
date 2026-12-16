'use client'

import styles from './used.module.css'
import './unused.module.css'

export function Client() {
  return <p className={styles.used}>Client component</p>
}
